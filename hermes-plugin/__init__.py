"""Hermes adapter for an existing Orbit deployment; no import-time I/O."""
import ipaddress
import hashlib
import json
import os
from pathlib import Path
import re
import uuid
import urllib.error
import urllib.parse
import urllib.request

UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
# BEGIN GENERATED WORKSPACE LIMITS
maxOperations = 32
maxRequestBytes = 150000
maxResponseBytes = 2000000
maxLabelCharacters = 120
# END GENERATED WORKSPACE LIMITS
ACTIONS = ("read", "describe", "preview", "apply", "history", "checkpoint", "restore")
MUTATIONS = ("apply", "checkpoint", "restore")
OPERATION_ID = re.compile(r"[a-zA-Z0-9_.:-]{1,128}")
SCHEMA = {
    "name": "orbit_workspace",
    "description": (
        "Read or edit the Orbit workspace explicitly configured for this Hermes profile. "
        "Use describe with catalog=true for the operation index, then catalog_operation for one validated schema. "
        "Read first; use actual IDs and revision. Preview before large edits. "
        "Apply/restore require base_revision; do not retry conflicts blindly. "
        "Restore requires the user's explicit rollback request and confirm=true. "
        "State does not expose terminal buffers or iframe contents. observed_revision "
        "acknowledges synchronization, not visual correctness. Browser display may lag."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "action": {"type": "string", "enum": list(ACTIONS)},
            "project_id": {"type": "string"},
            "catalog": {"type": "boolean"},
            "catalog_operation": {"type": "string", "minLength": 1, "maxLength": 128},
            "request": {"type": "object", "description": "Exact workspace request from the discovered catalog; omit workspace_id and actor. Keep op_id when recovering an unknown result."},
            "base_revision": {"type": "integer", "minimum": 0},
            "operations": {"type": "array", "items": {"type": "object"}, "minItems": 1, "maxItems": maxOperations},
            "label": {"type": "string", "maxLength": maxLabelCharacters},
            "checkpoint_id": {"type": "string"},
            "confirm": {"type": "boolean"},
            "operation_id": {"type": "string", "pattern": "^[a-zA-Z0-9_.:-]{1,128}$"},
            "intent": {"type": "string", "minLength": 1, "maxLength": 160},
        },
        "required": ["action"],
        "additionalProperties": False,
    },
}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


ERROR_RECOVERY = {
    "REVISION_CONFLICT": "Read current state and reconsider the change",
    "IDEMPOTENCY_CONFLICT": "Retain the original operation ID and exact payload; do not overwrite its identity",
    "RECOVERY_HOLD": "Owner must review the active recovery hold",
    "RECOVERY_POLICY_CHANGED": "Read current recovery policy; do not replay the previous change",
    "STUDIO_RELEASE_REVOKED": "Owner must review the revoked release",
    "BUNDLE_UNAVAILABLE": "Verify publication and refresh the bundle index",
    "UPGRADE_REQUIRED": "Reload or upgrade the client before editing",
    "PERMISSION_REQUIRED": "Review the configured authority",
    "RESOURCE_GONE": "Select an existing resource",
    "RESOURCE_BUSY": "Inspect status before considering a retry",
    "STORE_UNAVAILABLE": "Inspect deployment status; preserve uncertain operation identity",
    "REQUEST_TOO_LARGE": "Reduce the request size",
    "INVALID_OPERATION": "Review the operation schema",
}


def safe_http_error(error, capability, request_params):
    category = "REQUEST_REJECTED"
    try:
        raw = error.read(maxResponseBytes + 1)
        if len(raw) <= maxResponseBytes and capability.encode() not in raw:
            value = json.loads(raw)
            if isinstance(value, dict) and value.get("category") in ERROR_RECOVERY:
                category = value["category"]
    except Exception:
        pass
    identity = {key: request_params[key] for key in ("operation_id", "base_revision") if key in request_params}
    if isinstance(request_params.get("request"), dict) and "op_id" in request_params["request"]:
        identity["op_id"] = request_params["request"]["op_id"]
    return {"ok": False, "status": error.code, "category": category,
            "outcome": "unknown" if error.code >= 500 else "refused", **identity,
            "error": ERROR_RECOVERY.get(category, "Orbit rejected the request; inspect authorization and schema")}


def retain_mutation(runtime, workspace, params):
    """Write the exact credential-free envelope durably before mutation dispatch."""
    directory = Path(runtime) / "workspace-adapter-requests" / workspace
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(directory, 0o700)
    # Fixed digest filename, never a model-controlled path.
    filename = directory / (hashlib.sha256(params["operation_id"].encode()).hexdigest() + ".json")
    raw = json.dumps(params, sort_keys=True, separators=(",", ":")).encode()
    archived = directory / "completed" / filename.name
    if archived.exists():
        if archived.read_bytes() != raw:
            raise ValueError("Invalid Orbit retained operation payload")
        return
    if filename.exists():
        if filename.read_bytes() != raw:
            raise ValueError("Invalid Orbit retained operation payload")
        return
    if len(list(directory.glob("*.json"))) >= 128:
        raise ValueError("Invalid Orbit request retention full; archive resolved records explicitly")
    with filename.open("xb") as stream:
        os.chmod(filename, 0o600)
        stream.write(raw)
        stream.flush()
        os.fsync(stream.fileno())
    fd = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def archive_mutation(runtime, workspace, params, result):
    """An exact successful command receipt frees unresolved capacity, not history."""
    if not isinstance(result, dict) or not isinstance(result.get("command_receipt"), dict):
        return
    if result["command_receipt"].get("operation_id") != params["operation_id"]:
        return
    directory = Path(runtime) / "workspace-adapter-requests" / workspace
    filename = directory / (hashlib.sha256(params["operation_id"].encode()).hexdigest() + ".json")
    completed = directory / "completed"
    completed.mkdir(mode=0o700, exist_ok=True)
    os.chmod(completed, 0o700)
    target = completed / filename.name
    raw = json.dumps(params, sort_keys=True, separators=(",", ":")).encode()
    if not target.exists():
        try:
            os.link(filename, target)
        except FileExistsError:
            pass
    if target.read_bytes() != raw:
        raise ValueError("Invalid Orbit retained operation payload")
    fd = os.open(completed, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    filename.unlink(missing_ok=True)
    fd = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def endpoint(api):
    """Only numeric loopback destinations; never forward a capability remotely."""
    url = urllib.parse.urlsplit(api)
    if url.scheme not in ("http", "https") or url.username or url.password:
        raise ValueError("Orbit API must be an HTTP(S) numeric loopback origin")
    if not ipaddress.ip_address(url.hostname or "").is_loopback:
        raise ValueError("Orbit API must be a numeric loopback origin")
    if url.path not in ("", "/") or url.query or url.fragment:
        raise ValueError("Orbit API must be an origin without path, query or fragment")
    _ = url.port  # Validate malformed/out-of-range ports.
    return api.rstrip("/") + "/api/workspace/control"


def invoke(ctx, params):
    if not isinstance(params, dict) or params.get("action") not in ACTIONS:
        raise ValueError("Unknown workspace action")
    action = params["action"]
    allowed = {"action"}
    if action == "describe":
        allowed |= {"project_id", "catalog", "catalog_operation"}
        if "catalog" in params and type(params["catalog"]) is not bool:
            raise ValueError("catalog must be boolean")
        if "catalog_operation" in params and (not isinstance(params["catalog_operation"], str) or not 1 <= len(params["catalog_operation"]) <= 128):
            raise ValueError("Invalid Orbit catalog_operation")
        if "project_id" in params and (not isinstance(params["project_id"], str) or not UUID.fullmatch(params["project_id"])):
            raise ValueError("Invalid project_id")
    if action in ("apply", "preview"):
        allowed |= {"base_revision", "operations"}
    elif action == "restore":
        allowed |= {"base_revision", "checkpoint_id", "confirm"}
    elif action == "checkpoint":
        allowed |= {"label", "base_revision"}
    if action in MUTATIONS:
        allowed |= {"operation_id", "intent"}
    if set(params) - allowed:
        raise ValueError("Unexpected fields for workspace action")
    if action in MUTATIONS and ctx.get_config("allow_mutations", False) is not True:
        raise ValueError("Workspace mutations are disabled in this profile's plugin settings")
    if action in ("apply", "preview", "restore") or (action == "checkpoint" and "base_revision" in params):
        revision = params.get("base_revision")
        if type(revision) is not int or revision < 0:
            raise ValueError("Read the workspace first and supply its base_revision")
    if action in MUTATIONS and action != "checkpoint" and type(params.get("base_revision")) is not int:
        raise ValueError("Read the workspace first and supply its base_revision")
    if action in ("apply", "preview"):
        ops = params.get("operations")
        if not isinstance(ops, list) or not 1 <= len(ops) <= maxOperations or not all(isinstance(op, dict) for op in ops):
            raise ValueError("Provide 1–32 operation objects; Orbit validates each operation")
    if action == "restore" and (params.get("confirm") is not True or not isinstance(params.get("checkpoint_id"), str) or not params["checkpoint_id"]):
        raise ValueError("Restore requires checkpoint_id and explicit confirm=true")
    if action == "checkpoint" and (not isinstance(params.get("label", ""), str) or len(params.get("label", "")) > maxLabelCharacters):
        raise ValueError("Checkpoint label must be a string of at most 120 characters")
    if "operation_id" in params and (not isinstance(params["operation_id"], str) or not OPERATION_ID.fullmatch(params["operation_id"])):
        raise ValueError("Invalid operation_id")
    if "intent" in params and (not isinstance(params["intent"], str) or not 1 <= len(params["intent"]) <= 160):
        raise ValueError("Invalid intent")
    if "operation_id" in params and ("intent" not in params or "base_revision" not in params):
        raise ValueError("operation_id requires intent and base_revision")
    workspace = ctx.get_config("workspace_id", "")
    runtime = ctx.get_config("runtime_dir", "")
    if not isinstance(workspace, str) or not UUID.fullmatch(workspace):
        raise ValueError("Configure this profile's explicit workspace_id; workspaces are never auto-discovered")
    if not isinstance(runtime, str) or not Path(runtime).is_absolute():
        raise ValueError("Configure this profile's absolute runtime_dir")
    projection = Path(runtime) / "workspace-access" / (workspace + ".json")
    if not projection.exists() and (Path(runtime) / "workspace.sqlite").exists():
        raise ValueError("Invalid Orbit connection projection; restart/reconcile the server")
    record = projection if projection.exists() else Path(runtime) / "workspaces" / (workspace + ".json")
    config = json.loads(record.read_text())
    target = endpoint(config["api"])
    capability = config["capability"]
    if not isinstance(capability, str) or not capability or "\n" in capability or "\r" in capability:
        raise ValueError("Invalid Orbit capability record")
    request_params = dict(params)
    if action in MUTATIONS:
        request_params.setdefault("operation_id", str(uuid.uuid4()))
        request_params.setdefault("intent", action)
        if action == "checkpoint" and "base_revision" not in request_params:
            read_body = json.dumps({"action": "read", "workspace_id": workspace}).encode()
            read_request = urllib.request.Request(target, data=read_body, headers={
                "Authorization": "Bearer " + capability, "Content-Type": "application/json",
            })
            try:
                with urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect()).open(read_request, timeout=20) as response:
                    read_raw = response.read(maxResponseBytes + 1)
            except urllib.error.HTTPError as error:
                return {"ok": False, "status": error.code, "error": "Orbit rejected the request; check authorization and operation schema"}
            if len(read_raw) > maxResponseBytes or capability.encode() in read_raw:
                raise ValueError("Invalid Orbit read response")
            request_params["base_revision"] = json.loads(read_raw)["revision"]
    body = json.dumps({**request_params, "workspace_id": workspace}).encode()
    if len(body) > maxRequestBytes:
        raise ValueError("Workspace request is too large")
    if action in MUTATIONS:
        retain_mutation(runtime, workspace, request_params)
    request = urllib.request.Request(target, data=body, headers={
        "Authorization": "Bearer " + capability, "Content-Type": "application/json",
    })
    # Disable ambient proxy settings and redirects so credentials stay on loopback.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        with opener.open(request, timeout=20) as response:
            raw = response.read(maxResponseBytes + 1)
    except urllib.error.HTTPError as error:
        return safe_http_error(error, capability, request_params)
    except (urllib.error.URLError, TimeoutError, OSError):
        if action in MUTATIONS:
            return {"ok": False, "outcome": "unknown", "operation_id": request_params["operation_id"], "base_revision": request_params["base_revision"], "error": "Mutation outcome unknown. Reuse the exact key and payload or read before reconsidering; never blindly create a new mutation."}
        return {"ok": False, "error": "Orbit unavailable"}
    if len(raw) > maxResponseBytes:
        raise ValueError("Workspace response exceeds the size limit")
    if capability.encode() in raw:
        raise ValueError("Refusing a response containing the workspace capability")
    result = json.loads(raw)
    retention = {}
    if action in MUTATIONS:
        try:
            archive_mutation(runtime, workspace, request_params, result)
        except (OSError, ValueError):
            # A known response must not become unknown because housekeeping
            # failed. The original envelope remains available for exact replay.
            retention = {"retention": "archive_pending"}
    return {"ok": True, "result": result, **retention, **({"operation_id": request_params["operation_id"], "request_digest": hashlib.sha256(json.dumps(request_params, sort_keys=True, separators=(",", ":")).encode()).hexdigest()} if action in MUTATIONS else {})}

import importlib.util
import threading
import types

import sys
from hermes_sdk import Plugin


def _sibling(name):
    digest = hashlib.sha256(str(Path(__file__).resolve()).encode()).hexdigest()[:12]
    package_name = "orbit_desktop_sdk_" + digest
    if package_name not in sys.modules:
        package = types.ModuleType(package_name)
        package.__path__ = [str(Path(__file__).resolve().parent)]
        sys.modules[package_name] = package
    full = package_name + "." + name
    if full not in sys.modules:
        spec = importlib.util.spec_from_file_location(full, Path(__file__).resolve().parent / (name + ".py"))
        module = importlib.util.module_from_spec(spec)
        sys.modules[full] = module
        spec.loader.exec_module(module)
    return sys.modules[full]


_sdk = _sibling("hermes_adapter")
_resources = _sibling("resources")
_normal_resources = _sibling("normal_resources")
plugin = Plugin()
_sdk.activate(plugin)


class _Settings:
    def __init__(self, services):
        self.settings = services.settings
        self.services = services

    def get_config(self, key, default=None):
        return self.settings.get(key, default)


def _workspace_available(services) -> bool:
    cfg = _Settings(services)
    return not (cfg.get_config("resource_channel_file", "") or cfg.get_config("native_channel_file", ""))


def _resources_available(services) -> bool:
    cfg = _Settings(services)
    if cfg.get_config("resource_channel_file", ""):
        return True
    return bool(not cfg.get_config("native_channel_file", "") and cfg.get_config("normal_resource_directory", ""))


def _workspace(params):
    ctx = _Settings(_sdk.services())
    if not _workspace_available(ctx.services):
        return json.dumps({"ok": False, "error": "Orbit workspace is disabled in this profile"})
    try:
        result = invoke(ctx, params)
    except ValueError as error:
        # Only our validation messages are safe; JSON and URL parser errors are not.
        result = {"ok": False, "error": "Invalid workspace request or configuration"}
        if type(error) is ValueError and str(error).startswith(("Unknown ", "Unexpected ", "Workspace mutations", "Read the ", "Provide ", "Restore requires", "Checkpoint label", "Configure this", "Orbit API must", "Workspace request", "Workspace response", "Refusing ", "Invalid Orbit")):
            result["error"] = str(error)
    except Exception:
        result = {"ok": False, "error": "Orbit unavailable or runtime record invalid; check the local deployment"}
    return json.dumps(result)


_handlers = {}
_handlers_lock = threading.RLock()


def _resource(params):
    ctx = _Settings(_sdk.services())
    if not _resources_available(ctx.services):
        return json.dumps({"ok": False, "code": "normal_context_unavailable", "outcome": "not_started"})
    dedicated = ctx.get_config("resource_channel_file", "")
    normal = ctx.get_config("normal_resource_directory", "")
    key = (str(ctx.services.profile_home), dedicated, "" if dedicated else normal)
    with _handlers_lock:
        if key not in _handlers:
            class Collect:
                def get_config(self, name, default=None):
                    return ctx.get_config(name, default)

                def register_tool(self, **kwargs):
                    _handlers[key] = kwargs["handler"]

            (_resources if dedicated else _normal_resources).register(Collect())
        handler = _handlers[key]
    return handler(params)


_sdk.add_tool(plugin, name="orbit_resources", toolset="orbit_resources",
              schema=_resources.SCHEMA, handler=_resource, check_fn=_resources_available)
_sdk.add_tool(plugin, name="orbit_workspace", toolset="orbit_desktop",
              schema=SCHEMA, handler=_workspace, check_fn=_workspace_available)
