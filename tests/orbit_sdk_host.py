from hermes_sdk.testing import FakeServices, TestHost

KEYS = (
    "normal_resource_directory", "resource_channel_file", "native_channel_file",
    "runtime_dir", "workspace_id", "allow_mutations",
)


def attach(module, ctx):
    def services():
        values = {}
        for key in KEYS:
            value = ctx.get_config(key, None)
            if value is not None:
                values[key] = value
        return FakeServices(settings=values)

    def handler_for(name):
        def handler(args=None, **kwargs):
            with TestHost(module.plugin, services=services()) as host:
                return host.call_tool(name, args or {})
        return handler

    with TestHost(module.plugin, services=services()) as host:
        for item in module.plugin.tools:
            if host.is_tool_available(item.name):
                ctx.register_tool(
                    name=item.name, toolset=item.toolset,
                    schema={"name": item.name, "description": item.description,
                            "parameters": item.params.model_json_schema()},
                    handler=handler_for(item.name),
                )
