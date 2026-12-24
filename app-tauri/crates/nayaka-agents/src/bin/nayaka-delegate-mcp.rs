//! The delegation MCP server on its own, for tests. The app runs the same code from its own program.
fn main() {
    nayaka_agents::delegate_mcp::run();
}
