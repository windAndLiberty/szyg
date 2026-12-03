const renderName = 'szyg-business__director-render'
const generateName = 'szyg-business__content-video-create'
const nativeId = name => 'mcp:szyg-business:' + name
const videoTaskId = /^[A-Za-z0-9_-]{1,96}$/
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i

function parsed(value) {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value.replace(/^structuredContent:\s*/, '')) }
  catch { return null }
}

function invocation(block) {
  if (typeof block.id !== 'string' || !block.id) return null
  const wrapped = block.name === 'tool_call'
  const input = parsed(block.arguments)
  const toolId = wrapped ? input?.id : nativeId(block.name)
  const args = wrapped ? input?.args : input
  if (toolId === nativeId(renderName) && typeof args?.project_id === 'string' && uuid.test(args.project_id)) return {name:block.name, toolId, kind:'render'}
  if (toolId === nativeId(generateName) && args?.confirmed === true && typeof args.request_id === 'string' && uuid.test(args.request_id)) {
    return {name:block.name, toolId, kind:'generation', requestId:args.request_id.toLowerCase()}
  }
  return null
}

function nativeTextResult(block) {
  if (block?.type !== 'text' || typeof block.text !== 'string') return null
  // The native transcript can retain only the MCP control tool's framed JSON.
  // Parse the entire result envelope and check its tool identity below.
  const frame = /(?:^|\n)<<<EXTERNAL_UNTRUSTED_CONTENT id="([\da-f]+)">>>\nSource: API\n---\n([\s\S]*)\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="\1">>>$/.exec(block.text)
  return parsed(frame ? frame[2] : block.text)
}

function textResults(message) {
  return (Array.isArray(message?.content) ? message.content : [])
    .map(nativeTextResult).filter(Boolean)
}

function receiptOutputs(message, call) {
  const wrapper = message.toolName === 'tool_call'
  const envelopes = wrapper ? [message.details, ...textResults(message)] : [message]
  for (const envelope of envelopes) {
    if (wrapper && envelope?.tool?.id !== call.toolId) continue
    const result = wrapper ? envelope.result : envelope
    for (const receipt of [result?.details?.structuredContent, result?.structuredContent, ...textResults(result)]) {
      const payload = receipt?.data || receipt?.result || receipt
      if (call.kind === 'render') {
        if (typeof payload?.job_id === 'string' && uuid.test(payload.job_id)) {
          return [{kind:'render', id:payload.job_id}]
        }
      } else if (payload?.request_id === call.requestId && (payload.ok === true || (payload.ok === false && payload.status === 'partial')) &&
          Array.isArray(payload.tasks)) {
        // Only the signed-in submit endpoint's accepted task records are eligible for polling.
        return payload.tasks.slice(0, 4)
          .filter(task => typeof task?.task_id === 'string' && videoTaskId.test(task.task_id))
          .map(task => ({kind:'generation', id:task.task_id}))
      }
    }
  }
  return []
}

function directorRenderOutputs(messages) {
  const calls = new Map()
  const batches = []
  const seen = new Set()
  for (const message of messages) {
    if (message?.role === 'assistant' && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type !== 'toolCall') continue
        // A reused call ID may now identify a different tool.
        calls.delete(block.id)
        const call = invocation(block)
        if (call) calls.set(block.id, call)
      }
    } else if (message?.role === 'toolResult') {
      const call = calls.get(message.toolCallId)
      calls.delete(message.toolCallId)
      if (!call || call.name !== message.toolName) continue
      const outputs = []
      for (const output of receiptOutputs(message, call)) {
        const key = output.kind + ':' + output.id
        if (seen.has(key)) continue
        seen.add(key)
        outputs.push(output)
      }
      if (outputs.length) batches.push(outputs)
    }
  }
  return batches.reverse().flat()
}

module.exports = { directorRenderOutputs }
