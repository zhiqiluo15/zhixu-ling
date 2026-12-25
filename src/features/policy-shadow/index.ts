import type { LingFeature, UpstreamObserveContext } from '../../features.ts'
import { buildApprovalPolicyHint, ToolPolicyShadow } from './policy.ts'

const shadows = new Map<string, ToolPolicyShadow>()

function shadowFor(ctx: UpstreamObserveContext): ToolPolicyShadow {
  let shadow = shadows.get(ctx.dataDir)
  if (!shadow) {
    shadow = new ToolPolicyShadow(ctx.dataDir, { now: ctx.now })
    shadows.set(ctx.dataDir, shadow)
  }
  return shadow
}

const policyShadow: LingFeature = {
  id: 'policy-shadow',
  upstream: {
    observeToolCall(ctx, sessionId, workspace, toolCallId, name, input) {
      // Read-only shadow observation: writes local stats only and never changes the event flow.
      shadowFor(ctx).observeToolCall(sessionId, workspace, toolCallId, name, input)
    },
    observeToolStatus(ctx, sessionId, toolCallId, status) {
      shadowFor(ctx).observeToolStatus(sessionId, toolCallId, status)
    },
    approvalDecoration(ctx, toolName, toolInput, workspace) {
      const name = typeof toolName === 'string' ? toolName : null
      return { key: 'policyHint', value: buildApprovalPolicyHint(name, toolInput, workspace) }
    },
  },
  gateway: {
    webAssets: ['policy-shadow.css', 'policy-shadow.js'],
  },
}

export default policyShadow
