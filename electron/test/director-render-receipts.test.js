const test = require('node:test')
const assert = require('node:assert/strict')
const { directorRenderOutputs } = require('../openclaw/director-render-receipts')

const name = 'szyg-business__content-video-create'
const toolId = 'mcp:szyg-business:' + name
const requestId = '019877aa-3d5b-4f99-b0fe-fadcacca1221'
const args = {request_id:requestId, confirmed:true}
const accepted = {ok:true, request_id:requestId, tasks:[{task_id:'clip_a'}, {task_id:'clip-b'}]}

function invocation(id, name, args) {
  return {role:'assistant', content:[{type:'toolCall', id, name, arguments:args}]}
}
function result(id, name, structuredContent) {
  return {role:'toolResult', toolCallId:id, toolName:name, details:{structuredContent}}
}
const output = id => ({kind:'generation',id})

test('bound managed receipts preserve accepted batch order, newest batches first and idempotent duplicates once', () => {
  const calls = [
    invocation('a',name,args), result('a',name,accepted),
    invocation('b',name,args), result('b',name,accepted),
    invocation('c','tool_call',{id:toolId,args}),
  ]
  const partial = {ok:false, status:'partial', request_id:requestId, tasks:[{task_id:'../outside'}, {task_id:'clip-c'}]}
  const envelope = {tool:{id:toolId}, result:{content:[{type:'text',text:'structuredContent: '+JSON.stringify(partial)}]}}
  const frame = ['<<<EXTERNAL_UNTRUSTED_CONTENT id="afca">>>','Source: API','---',JSON.stringify(envelope),'<<<END_EXTERNAL_UNTRUSTED_CONTENT id="afca">>>'].join('\n')
  calls.push({role:'toolResult', toolCallId:'c', toolName:'tool_call', content:[{type:'text',text:frame}]})
  assert.deepEqual(directorRenderOutputs(calls), ['clip-c','clip_a','clip-b'].map(output))
})

test('managed task history requires confirmed native calls, exact tool and request identities and accepted task IDs', () => {
  const start = invocation('a',name,args)
  const end = result('a',name,accepted)
  for (const messages of [
    [end], [start], [{...start,role:'user'},end], [start,{...end,role:'assistant'}],
    [invocation('a',name,{...args,confirmed:false}),end], [invocation('a',name,{...args,request_id:[requestId]}),end],
    [start,result('other',name,accepted)], [start,result('a','szyg-business__content-video-status',accepted)],
    [start,result('a',name,{...accepted,request_id:'unrelated'})], [start,result('a',name,{...accepted,ok:false})],
    [start,result('a',name,{...accepted,tasks:[{task_id:'foo/bar'}],task_id:'bad'})],
    [start,invocation('a','unrelated',args),end],
    [invocation('a','tool_call',{id:toolId,args}),{...end,toolName:'tool_call',details:{tool:{id:'different'},result:{structuredContent:accepted}}}],
  ]) assert.deepEqual(directorRenderOutputs(messages),[])
})
