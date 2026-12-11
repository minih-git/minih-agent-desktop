//! Registered tool classification: risk, the contract-mode allowlist, and which
//! names report rather than work.
//!
//! All three are flat tables over tool names: which risk a name carries by
//! default, which names a Plan or Goal turn may reach, and which names a turn
//! uses only to say something. They live apart from the permission manager that
//! consumes them so the manager keeps owning pending requests and decisions
//! rather than tool catalogs.

use super::Risk;

/// The tool names a turn uses to *report*, not to work.
///
/// `SessionSend` hands work or an answer to another session and `TodoWrite`
/// rewrites the turn's own task list; neither touches the person's files,
/// processes, or accounts. A reader asking "did this turn do anything after it
/// spoke" needs both: a report followed only by these is still the last thing
/// that happened (`session_collaboration::settlement`).
pub const REPORTING_TOOL_NAMES: [&str; 2] = ["SessionSend", "TodoWrite"];

/// Whether a tool name belongs to `REPORTING_TOOL_NAMES`.
pub fn is_reporting_tool(tool_name: Option<&str>) -> bool {
    tool_name.is_some_and(|name| REPORTING_TOOL_NAMES.contains(&name))
}

impl super::PermissionManager {
    pub fn tool_risk_with_declared(tool_name: &str, declared: Option<&str>) -> Risk {
        match tool_name {
            "Read" | "Glob" | "Grep" | "ScheduledTaskList" | "TodoWrite" | "SessionList"
            | "SessionResult" | "SessionHistorySearch" | "MemorySearch"
            // Reads change nothing; Stop ends a process and keeps Medium.
            | "BackgroundTaskList" | "BackgroundTaskOutput"
            // A `TaskReport` writes the reporting task's own row and nothing else:
            // it is how a task says it is stuck, which is not an action on the
            // person's files or accounts (employee mode 0.5 slice 4a).
            | "TaskReport" => Risk::Low,
            // Sending starts another session's Agent and spends its quota;
            // creating one brings a durable session into the user's list.
            "Write" | "Edit" | "Bash" | "GenerateImages" | "SessionSend" | "SessionCreate" => {
                Risk::High
            }
            name if name.starts_with("plugin_") => match declared {
                Some("low") => Risk::Low,
                Some("high") => Risk::High,
                Some("medium") => Risk::Medium,
                // A missing or malformed manifest declaration is not a
                // low-risk grant. Medium preserves the normal approval path.
                _ => Risk::Medium,
            },
            // MCP servers are user-configured but their tools are opaque; a
            // self-declared annotation comes from the server, so it is not
            // trusted and never lowers the approval path.
            name if name.starts_with("mcp_") => Risk::Medium,
            _ => Risk::Medium,
        }
    }

    /// The shared contract-mode allowlist. Plan and Goal expose the same
    /// read/inspect core plus Bash; only their submit tool differs, and that one
    /// is a sidecar-side tool that never reaches this gate. `new_context` and
    /// `ContextUsage` are sidecar-side too, listed so both sides agree.
    pub fn plan_mode_allows(tool_name: &str) -> bool {
        matches!(
            tool_name,
            "Read"
                | "Glob"
                | "Grep"
                | "Bash"
                | "BrowserPreview"
                | "new_context"
                | "ContextUsage"
                // Recall reads host-owned history and learned memory and changes
                // nothing, so a read-only contract negotiation may use it.
                | "SessionHistorySearch"
                | "MemorySearch"
                // Background processes belong to the session, not to a turn, and
                // Bash is admitted here: a Plan or Goal turn may start a dev
                // server, read it, and end it under the same rule. Reading is
                // free; Stop carries the registered medium risk, so it still
                // takes the normal approval path in these modes.
                | "BackgroundTaskList"
                | "BackgroundTaskOutput"
                | "BackgroundTaskStop"
        )
    }
}
