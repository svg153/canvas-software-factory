# Known Issues: invoke_canvas_action Runtime Bug

## Problem

When calling `invoke_canvas_action` with object inputs, the Copilot runtime systematically fails with the error:

```
Input value for "input" is not of type "object"
```

This occurs even when:
- The JSON schema is correct (`type: "object", properties: {...}`)
- The input is a valid JSON object
- Actions without input (like `get_state`) work fine

## Root Cause

This is a **Copilot runtime bug**, not an extension bug. The runtime appears to receive inputs as escaped JSON strings instead of properly parsed objects when passing them to `invoke_canvas_action`.

## Workaround: Direct Runner Script Usage

Until the runtime bug is fixed, use the runner script directly via PowerShell:

```powershell
$repo = "C:\path\to\canvas-software-factory"
$runner = "$repo\com.github.copilot\extensions\software-factory\runner\sf.mjs"

# Initialize factory
node $runner init $repo --repo owner/name --project 123

# Add idea
node $runner idea $repo "Your feature idea here"

# Run intake
node $runner intake $repo

# Start factory
node $runner start $repo

# Get next task
node $runner next $repo

# Complete task (after writing result report)
node $runner complete $repo <task-id>

# Register PR
node $runner pr $repo <task-id> <pr-number>

# Check status
node $runner status $repo
```

## Impact

- **Canvas UI actions**: Cannot be triggered programmatically via `invoke_canvas_action`
- **Factory operations**: Must be performed via direct runner script calls
- **User experience**: Requires manual PowerShell commands instead of canvas interaction

## Testing

The runner script works correctly when called directly:

```powershell
# This works
node $runner status $repo

# This fails
invoke_canvas_action with actionName="get_state" and input={}
```

## Related

- GitHub Issue: #114 (this documentation)
- Extension version: v0.1.8
- Runtime: Copilot CLI

## Status

**Workaround active**: Use runner script directly for all factory operations until runtime bug is resolved.
