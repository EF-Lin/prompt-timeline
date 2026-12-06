import { expect, test } from 'claude-code/testing'

import { promptsOf, promptText } from './register'

test('stored rows give the typed prompts in order, framing stripped', () => {
  const found = promptsOf([
    { role: 'user', uuid: 'a', text: 'first' },
    { role: 'assistant', uuid: 'b', text: 'reply' },
    { role: 'user', uuid: 'c', text: '', toolResults: [{}] },
    { role: 'user', uuid: 'd', text: '<system-reminder>ctx</system-reminder>\nsecond' },
    { role: 'user', uuid: 'e', text: '<command-name>/example-command</command-name>' },
    { role: 'user', uuid: 'f', text: 'third' },
  ])
  expect(found.map(p => p.text)).toEqual(['first', 'second', 'third'])
})

test('a reload lists every stored prompt before any row is drawn', async ($, on) => {
  on('command.register', () => ({ value: { command: 'prompt-timeline' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 's1' }) as never)
  on('store.get', () => ({ value: undefined }) as never)
  on('clock.after', () => ({ value: undefined }) as never)
  on('session.messages', () => ({
    value: [
      { role: 'user', uuid: ID1, text: 'old one', toolUses: [] },
      { role: 'user', uuid: ID2, text: 'old two', toolUses: [] },
    ],
  }) as never)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await pane.find({ type: 'Text', text: /prompts/ }))?.text).toBe('2 prompts')
  expect((await pane.find({ type: "Text", text: /^old two/ }))?.text).toBe("old two")
  await pane.unmount()
})

const PANE = {
  plugin: 'prompt-timeline',
  component: 'Pane',
  requestId: 'prompt-timeline',
  props: {
    title: 'Timeline',
    isFocused: false,
    bodyColumns: 30,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

const ID1 = '11111111-2222-3333-4444-555555555555'
const ID2 = '66666666-7777-8888-9999-000000000000'

const userRow = (requestId: string, text: string, onScreen: { first: number; last: number; of: number } | null) =>
  ({
    plugin: 'prompt-timeline',
    surface: 'desktop',
    component: 'UserMessage',
    requestId,
    props: { text, origin: { kind: 'composer' }, isExpanded: true, onScreen },
  }) as never

test('only prompts a person typed count', () => {
  expect(promptText('hello', 'composer')).toBe('hello')
  expect(promptText('/example-command', 'composer')).toBeUndefined()
  expect(promptText('<system-reminder>x', 'composer')).toBeUndefined()
  expect(promptText('hello', 'task-notification')).toBeUndefined()
})

test('each prompt drawn becomes a dot; stars toggle', async ($, on) => {
  on('command.register', () => ({ value: { command: 'prompt-timeline' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const r1 = await $.ui.mount(userRow(ID1, '請幫我整理這份清單',{ first: 0, last: 3, of: 4 }))
  const r2 = await $.ui.mount(userRow(ID2, 'second prompt', null))

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await pane.find({ type: 'Text', text: /2 prompts/ }))?.text).toBe('2 prompts')
  const first = await pane.find({ type: 'Button', key: `dot-${ID1.slice(0, 24)}` })
  console.log('PRESS', JSON.stringify(await $.ui.press({ plugin: 'prompt-timeline', key: `dot-${ID1.slice(0, 24)}` })))
  expect(first?.props?.label).toBe("◉  1")
  expect((await pane.find({ type: "Text", text: /^請幫我/ }))?.text).toMatch(/^請幫我整理/)

  await $.ui.press({ plugin: 'prompt-timeline', key: `star-${ID2.slice(0, 24)}` })
  await pane.unmount()
  const again = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await again.find({ type: 'Text', text: /★/ }))?.text).toBe('2 prompts · 1 ★')

  await again.unmount()
  for (const surface of ['terminal', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /prompts/ }))?.text).toBe('2 prompts · 1 ★')
    await ui.unmount()
  }
  await r1.unmount()
  await r2.unmount()
})

test('scrolling to a reply lights the prompt it answers', async ($, on) => {
  const R1 = 'aaaaaaaa-1111-0000-0000-000000000001'
  const R2 = 'bbbbbbbb-2222-0000-0000-000000000002'
  on('command.register', () => ({ value: { command: 'prompt-timeline' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 's1' }) as never)
  on('store.get', () => ({ value: undefined }) as never)
  on('clock.after', () => ({ value: undefined }) as never)
  on('session.messages', () => ({
    value: [
      { role: 'user', uuid: ID1, text: 'first ask', toolUses: [] },
      { role: 'assistant', uuid: R1, text: 'answer one', toolUses: [{ tool_use_id: 'toolu_1' }] },
      { role: 'user', uuid: ID2, text: 'second ask', toolUses: [] },
      { role: 'assistant', uuid: R2, text: 'answer two', toolUses: [] },
    ],
  }) as never)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const reply = (requestId: string, onScreen: unknown) =>
    $.ui.mount({
      plugin: 'prompt-timeline',
      surface: 'desktop',
      component: 'AssistantMessage',
      requestId,
      props: { text: 'x', isFirstOfReply: true, onScreen },
    } as never)

  const a = await reply(R2, { first: 0, last: 3, of: 4 })
  let pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await pane.find({ type: 'Button', key: `dot-${ID2.slice(0, 24)}` }))?.props?.label).toBe('◉  2')
  await pane.unmount()

  // Scrolled up: the first reply is now the topmost row on screen.
  const b = await reply(R1, { first: 0, last: 3, of: 4 })
  pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await pane.find({ type: 'Button', key: `dot-${ID1.slice(0, 24)}` }))?.props?.label).toBe('◉  1')
  await pane.unmount()
  await a.unmount()
  await b.unmount()
})

test('where the transcript cannot scroll, a press marks the dot', async ($, on) => {
  on('command.register', () => ({ value: { command: 'prompt-timeline' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.scroll', () => ({ deny: 'transcript not scrollable here' }) as never)
  on('session.id', () => ({ value: 's1' }) as never)
  on('ui.toast', () => ({ value: undefined }) as never)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  const row = await $.ui.mount(userRow(ID1, 'a long prompt\nwith two lines', null))
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await $.ui.press({ plugin: 'prompt-timeline', key: `dot-${ID1.slice(0, 24)}` })
  await pane.unmount()
  const again = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await again.find({ type: 'Button', key: `dot-${ID1.slice(0, 24)}` }))?.props?.label).toBe('◉  1')
  expect(await again.find({ type: 'Text', text: /^a long prompt/ })).toBeDefined()
  await again.unmount()
  await row.unmount()
})


test('a prompt in the transcript carries its #n tag above the engine row', async ($, on) => {
  on('clock.after', () => ({ value: undefined }) as never)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine row</Text>
  })
  for (const surface of ['desktop', 'terminal', 'vscode', 'mobile'] as const) {
    const row = await $.ui.mount({ ...(userRow(ID1, 'hello there', null) as object), surface } as never)
    expect((await row.find({ type: 'Text', text: /engine row/ }))?.text).toBe('engine row')
    expect((await row.find({ type: 'Text', text: /^#\d/ }))?.text).toMatch(/^#\d+$/)
    await row.unmount()
  }
})

test('an older prompt drawn with no origin stamp still gets its tag', async ($, on) => {
  on('command.register', () => ({ value: { command: 'prompt-timeline' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 's1' }) as never)
  on('store.get', () => ({ value: undefined }) as never)
  on('clock.after', () => ({ value: undefined }) as never)
  on('session.messages', () => ({ value: [{ role: 'user', uuid: ID2, text: 'older prompt', toolUses: [] }] }) as never)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine row</Text>
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const row = await $.ui.mount({
    plugin: 'prompt-timeline',
    surface: 'desktop',
    component: 'UserMessage',
    requestId: ID2,
    props: { text: 'older prompt', origin: { kind: 'unclassified' }, isExpanded: true, onScreen: null },
  } as never)
  expect((await row.find({ type: 'Text', text: /^#\d/ }))?.text).toBe('#1')
  await row.unmount()
})

test('the filter lists the starred prompts alone, keeping their numbers', async ($, on) => {
  on('clock.after', () => ({ value: undefined }) as never)
  on('store.set', () => ({ value: { isSet: true, version: 1 } }) as never)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  const r1 = await $.ui.mount(userRow(ID1, 'plain one', null))
  const r2 = await $.ui.mount(userRow(ID2, 'starred two', null))
  let pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await $.ui.press({ plugin: 'prompt-timeline', key: `star-${ID2.slice(0, 24)}` })
  await $.ui.press({ plugin: 'prompt-timeline', key: 'filter' })
  await pane.unmount()
  pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await pane.find({ type: 'Button', key: `dot-${ID1.slice(0, 24)}` })).toBeUndefined()
  expect((await pane.find({ type: 'Button', key: `dot-${ID2.slice(0, 24)}` }))?.props?.label).toMatch(/ 2$/)
  await $.ui.press({ plugin: 'prompt-timeline', key: 'filter' })
  await pane.unmount()
  pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await pane.find({ type: 'Button', key: `dot-${ID1.slice(0, 24)}` })).toBeDefined()
  await pane.unmount()
  await r1.unmount()
  await r2.unmount()
})

test('the filter is remembered for the conversation', async ($, on) => {
  const saved = new Map<string, unknown>([['onlyStarred:s9', true], ['stars:s9', [ID2.slice(0, 24)]]])
  on('command.register', () => ({ value: { command: 'prompt-timeline' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 's9' }) as never)
  on('store.get', (_, e) => ({ value: saved.get((e as { key: string }).key) }) as never)
  on('clock.after', () => ({ value: undefined }) as never)
  on('session.messages', () => ({
    value: [
      { role: 'user', uuid: ID1, text: 'plain', toolUses: [] },
      { role: 'user', uuid: ID2, text: 'starred', toolUses: [] },
    ],
  }) as never)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await pane.find({ type: 'Button', key: `dot-${ID1.slice(0, 24)}` })).toBeUndefined()
  expect(await pane.find({ type: 'Button', key: `dot-${ID2.slice(0, 24)}` })).toBeDefined()
  expect((await pane.find({ type: 'Button', key: 'filter' }))?.props?.label).toBe('★ 只看星號')
  await pane.unmount()
})
