export const usage = `Usage:
  pinata demo [--palette name]                     steer an offline practice fleet
  pinata runs [--workspace path]                   list project run directories
  pinata view <run-directory>|--latest [--palette name]
  pinata status <run-directory>|--latest           inspect retained state
  pinata logs <run-directory> [--since revision]   inspect retained events
  pinata result|conversation|changes <run-directory> <worker> [assignment]
  pinata query <run-directory> <query.json|->      query retained data
  pinata doctor                                    check local prerequisites
  pinata config explain                            trace local settings to their source
  pinata agents [list|show <name>|validate]        discover agent definitions
  pinata schema [name] --json                      generated canonical JSON Schema
  pinata tools --json                              discover tool schemas

Examples:
  pinata runs --workspace .
  pinata status --latest --human
  pinata view --latest --workspace .
  pinata logs RUN_DIR --since 5 --human
  pinata result RUN_DIR scout 1 --human
  pinata conversation RUN_DIR scout 1 --human
  pinata changes RUN_DIR builder --human
  pinata agents list --human
  pinata agents show reviewer --human
  pinata agents validate --definitions ./agents --human
  pinata doctor --workspace .
  pinata config explain --agent-dir ~/.pi/agent --json

Use --human for summaries as shown above or --json for canonical JSON.
runs, doctor and config explain default to human output. Other reads default to
formatted JSON, including when redirected. Conversation accepts --cursor.
Use --workspace for project discovery or --latest. Agents, doctor and config
explain accept --workspace and --agent-dir. Only agents accepts repeatable
--definitions and an explicit trusted --bootstrap module.
Operate fleets through Pi tools, pi.events RPC or an embedded host. Recovery
and application require an owning runtime.
Exit codes: 0 observed, 1 failed or uncertain application, 2 invalid or rejected request.
Execution completion does not certify correctness.`;
