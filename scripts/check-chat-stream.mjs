import assert from 'node:assert/strict'
import { turnCalls,modelReadout,taskTree,dialTravel,stationOf } from '../crates/opencowork-shell/static/instrument.mjs'
import { readChatStream, appendChatEvent } from '../crates/opencowork-shell/static/chat-stream.mjs'
import { processMessageGroups } from '../crates/opencowork-shell/static/ui-controls.mjs'

const encoder = new TextEncoder()
const messages = [
  { type: 'started', turn_id: 'demo', session_id: 'session-demo' },
  { type: 'event', event: { type: 'assistant_text_delta', text: '你好🌏\n第二行' } },
  { type: 'complete', response: { status: 'completed', sessionId: 'session-demo' } },
]
const wire = encoder.encode(messages.map(JSON.stringify).join('\r\n'))
const received = []
const response = new Response(new ReadableStream({
  start(controller) {
    // Split UTF-8 characters, JSON tokens, and CRLF boundaries.
    for (const byte of wire) controller.enqueue(new Uint8Array([byte]))
    controller.close()
  },
}))
assert.equal((await readChatStream(response, (message) => received.push(message))).status, 'completed')
assert.deepEqual(received, messages)
await assert.rejects(readChatStream(new Response('{"type":"started"}\n'), () => {}), /before the turn was saved/)
await assert.rejects(readChatStream(new Response('{"type":"error","message":"failed"}\n'), () => {}), /failed/)

let release
let firstSeen
const seen = new Promise((resolve) => { firstSeen = resolve })
const incremental = new Response(new ReadableStream({
  start(controller) {
    controller.enqueue(encoder.encode(JSON.stringify(messages[1]) + '\n'))
    release = () => {
      controller.enqueue(encoder.encode(JSON.stringify(messages[2]) + '\n'))
      controller.close()
    }
  },
}))
const reading = readChatStream(incremental, () => firstSeen())
await seen
release()
await reading

const projected = []
appendChatEvent(projected, { type: 'assistant_text_delta', text: '检查' })
appendChatEvent(projected, { type: 'assistant_text_delta', text: '文件' })
appendChatEvent(projected, { type: 'tool_call', id: '1', name: 'read_file', input: '{}' })
assert.deepEqual(processMessageGroups(projected), [{ start: 0, end: 0, count: 2 }])
appendChatEvent(projected, { type: 'message_stop' })
appendChatEvent(projected, { type: 'tool_result', tool_use_id: '1', tool_name: 'read_file', output: 'ok', is_error: false })
const streamedGroups = processMessageGroups(projected)
assert.deepEqual(streamedGroups, [{ start: 0, end: 1, count: 3 }])
appendChatEvent(projected, { type: 'assistant_text_delta', text: '完成' })
assert.deepEqual(processMessageGroups(projected), streamedGroups)
assert.equal(projected.length, 3)
assert.equal(projected[0].blocks[0].text, '检查文件')
assert.equal(projected[0].blocks[1].id, '1')
assert.equal(projected[1].role, 'tool')
assert.equal(projected[2].blocks[0].text, '完成')
console.log('PASS: incremental events, split UTF-8, incomplete streams, errors, and tool/message order')

const reasoning = []
appendChatEvent(reasoning, { type: 'assistant_reasoning_delta', text: '先检查', field: 'reasoning_content', provider: 'fixture', model: 'model' })
appendChatEvent(reasoning, { type: 'assistant_reasoning_delta', text: '约束。', field: 'reasoning_content', provider: 'fixture', model: 'model' })
appendChatEvent(reasoning, { type: 'assistant_text_delta', text: '然后读取文件。' })
appendChatEvent(reasoning, { type: 'tool_call_delta', index: 0, id: 'a', arguments_delta: '{"path":' })
appendChatEvent(reasoning, { type: 'tool_call_delta', index: 1, id: 'b', name: 'read_file', arguments_delta: '{' })
appendChatEvent(reasoning, { type: 'tool_call_delta', index: 0, name: 'read_file', arguments_delta: '"你好.txt"}' })
assert.equal(reasoning[0].blocks[0].text, '先检查约束。')
assert.equal(reasoning[0].blocks[1].type, 'text')
assert.equal(reasoning[0].blocks[2].input, '{"path":"你好.txt"}')
appendChatEvent(reasoning, { type: 'tool_call', id: 'a', name: 'read_file', input: '{"path":"你好.txt"}' })
assert.equal(reasoning[0].blocks[2].type, 'tool_use')
assert.equal(reasoning[0].blocks.filter(block => block.type === 'tool_call_draft').length, 1)
assert.equal(reasoning[0].blocks.find(block => block.type === 'tool_call_draft').id, 'b')
appendChatEvent(reasoning, { type: 'assistant_finish', reason: 'length' })
appendChatEvent(reasoning, { type: 'message_stop' })
assert.equal(reasoning[0].finish_reason, 'length')
assert.equal(reasoning[0].__finished, true)
console.log('PASS: ordered reasoning, interleaved tool drafts and saved finish reasons')

const prompt = task_id => ({role:'user', task_id, blocks:[{type:'text',text:'check'}]})
const action = name => ({role:'assistant',blocks:[{type:'tool_use',name,id:'common',input:'{}'}]})
const result = output => ({role:'tool',blocks:[{type:'tool_result',tool_use_id:'common',output}]})
const old = [prompt(), action('write_file'), result('old')]
const active = [prompt('a'), action('read_file'), result('first'), prompt('a'), action('grep_search'), result('second')]
const outputs = items => items.map(item => item.result?.output)
assert.deepEqual(outputs(turnCalls([...old, ...active])), ['second','first'])
assert.deepEqual(outputs(turnCalls(active.slice(3), [...old, ...active.slice(0,3)])), ['second','first'])
assert.deepEqual(turnCalls([...active,prompt('b')]), [])
assert.deepEqual(turnCalls([...active,prompt()]), [])
assert.deepEqual(outputs(turnCalls([...active,action('read_file')])), [undefined,'second','first'])
console.log('PASS: tool instrument groups steering, archives, new tasks and repeated call IDs')

for (const start of [-181, -90, 0, 76.2, 179, 358]) {
  for (let sector = 0; sector < 20; sector++) {
    const move = dialTravel(start, sector)
    assert.ok(Math.abs(move.end - start) <= 180)
    assert.ok(Math.abs(Math.cos((move.end + sector*18) * Math.PI / 180) - 1) < 1e-7)
    assert.ok(Math.abs(move.contact - move.end) <= 3)
    const repeat = dialTravel(move.end, sector)
    assert.ok(Math.abs(repeat.end - move.end) < 1e-7)
    assert.ok(repeat.contact !== repeat.end && repeat.duration < 300)
  }
}
assert.equal(stationOf('read'),stationOf('read_file'))
assert.notEqual(stationOf('edit_file'),stationOf('write_file'))
assert.notEqual(stationOf('glob_search'),stationOf('grep_search'))
assert.notEqual(stationOf('unknown-plugin'),stationOf('read_file'))
console.log('PASS: independent tool positions, shortest rotation, fixed detent and repeated calls')

const savedRecord = {id:'abc',taskId:'a',elapsedMs:1000,firstTextMs:200,contextWindow:8000,usage:{output_tokens:23,input_tokens:202,cache_read_input_tokens:40}}
const liveRecord = {...savedRecord,usage:{output_tokens:42,input_tokens:222,cache_read_input_tokens:40}}
const sample = modelReadout([savedRecord,{...savedRecord,id:'ignore',taskId:'b'}],new Map([['abc',liveRecord]]),'a')
assert.equal(sample.total,304)
assert.equal(sample.remaining,7696)
assert.equal(sample.first,200)
assert.equal(sample.rate,42)
assert.equal(modelReadout([savedRecord],null,'old'),undefined)
assert.deepEqual(taskTree([{id:'b',parent:'a'},{id:'a',parent:'root'},{id:'c',parent:'b'}]).map(t=>[t.id,t.level]),[['a',0],['b',1],['c',2]])
console.log('PASS: task-scoped metrics, cache buckets, live updates and nested children')
