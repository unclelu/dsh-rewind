/**
 * Snapshot-level visibility probes: the wrapper must turn an executed rewind's
 * `[target, marker]` span into `visibility: 'hidden'` before the Chat builder
 * computes `order`, while keeping the nodes in the store for composer refill.
 */
import { describe, expect, it, vi } from 'vitest'
import type { CommandNode } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { RETIRED_REWIND_COMMAND, REWIND_MARKER_KIND, isWithdrawnSeq, rewindCutsOf, type ChatConversationViewNode, type RewindCut } from '../src/client/hidden.ts'
import { rewindMarkerDefinition } from '../src/client/marker-node.ts'
import { installChatViewVisibility, RewindVisibilityBuilder } from '../src/client/visibility.ts'

type Node = ChatConversationViewNode

function turnLocation(turn: number, startSeq: number): unknown {
  return {
    kind: 'turn',
    turn: {
      turn,
      status: 'closed',
      steps: [],
      start: { seq: startSeq, time: 0, type: 'turn/start', data: { turn } },
      end: { seq: startSeq + 100, time: 0, type: 'turn/end', data: { turn, reason: { kind: 'completed' } } },
      data: {},
    },
  }
}

function node(
  key: string,
  kind: string,
  anchorSeq: number,
  data: unknown,
  turn?: number,
  startSeq?: number,
): Node {
  return {
    key,
    kind,
    id: key,
    target: 'chat',
    anchorSeq,
    location: turn === undefined ? { kind: 'session' } : turnLocation(turn, startSeq ?? 1),
    visibility: 'visible',
    data,
  } as unknown as Node
}

function user(key: string, anchorSeq: number, turn: number, startSeq: number): Node {
  return node(key, 'user', anchorSeq, {
    kind: 'user', seq: anchorSeq, time: 0,
    content: [{ type: 'text', text: key }], source: { kind: 'user' },
  }, turn, startSeq)
}

function assistant(key: string, anchorSeq: number, turn: number, startSeq: number): Node {
  return node(key, 'assistant-step', anchorSeq, {
    status: 'settled', turn, step: 1, blocks: [{ kind: 'text', text: key }], time: 0,
  }, turn, startSeq)
}

function turnProcess(key: string, anchorSeq: number, turn: number, startSeq: number): Node {
  return node(key, 'turn-process', anchorSeq, {
    turn, controlAnchorSeq: startSeq, processStartSeq: startSeq,
    answerAnchorSeq: null, answerStep: null, inlineReasoning: false,
    messageCount: 1, toolCallCount: 0, subagentCount: 0,
  }, turn, startSeq)
}

function command(key: string, anchorSeq: number, seq: number, target: number, marker: number): Node {
  return node(key, 'command', anchorSeq, {
    kind: 'command', seq, time: 0, commandId: key, name: RETIRED_REWIND_COMMAND,
    args: `@${target} chat`, outcome: { kind: 'success', sourceEventSeq: marker },
  } as unknown as CommandNode)
}

function marker(key: string, markerSeq: number, target: number, seqs: readonly number[]): Node {
  return node(key, 'context', markerSeq, {
    seq: markerSeq,
    time: 0,
    content: [],
    source: { kind: 'dsh-rewind' },
    producer: { role: 'inject', label: 'dsh-rewind' },
    form: null,
    rewind: { target, marker: markerSeq, seqs },
  })
}

class FakeBuilder {
  nodes = new Map<string, Node>()
  order: readonly string[] = []

  get empty(): unknown {
    return { order: [], nodes: new Map() }
  }

  replace(input: { readonly nodes: readonly Node[] }): unknown {
    this.nodes = new Map(input.nodes.map(value => [value.key, value]))
    return this.recompute()
  }

  apply(input: { readonly upserts: readonly Node[] }): unknown {
    for (const value of input.upserts) this.nodes.set(value.key, value)
    return this.recompute()
  }

  groupInput(): unknown {
    return { kind: 'replace', order: this.order, readNode: (key: string) => this.nodes.get(key) }
  }

  publish(): void {}

  protected recompute(): unknown {
    this.order = [...this.nodes.values()]
      .filter(value => value.visibility !== 'hidden')
      .sort((left, right) => left.anchorSeq - right.anchorSeq)
      .map(value => value.key)
    return { order: this.order, nodes: this.nodes }
  }
}

const timeline = { turnOrder: [1, 2], turns: new Map() }

const baseNodes = (): Node[] => [
  turnProcess('p1', 0.9, 1, 1),
  user('u1', 5, 1, 1),
  assistant('a1', 6, 1, 1),
  turnProcess('p2', 29.9, 2, 30),
  user('u2', 35, 2, 30),
  assistant('a2', 36, 2, 30),
]

describe('rewindCutsOf', () => {
  it('reads one cut per marker node', () => {
    expect(rewindCutsOf([marker('m1', 20, 5, [5, 6]), marker('m2', 45, 35, [35, 36])]))
      .toEqual<RewindCut[]>([
        { target: 5, marker: 20, seqs: [5, 6] },
        { target: 35, marker: 45, seqs: [35, 36] },
      ])
  })

  it('ignores non-marker nodes and malformed coordinates', () => {
    expect(rewindCutsOf([
      command('cmd', 40, 40, 5, 20),
      node('bad-a', 'context', 3, { rewind: { target: 1 } }),
      node('bad-b', 'context', 4, { rewind: { marker: 4 } }),
      node('bad-c', 'context', 6, { rewind: { target: 9, marker: 6 } }),
      node('bad-d', 'context', 7, { rewind: { target: 1.5, marker: 7 } }),
      node('bad-e', 'context', 8, { rewind: { target: 5, marker: 9, seqs: [] } }),
      node('bad-f', 'context', 9, { rewind: { target: 5, marker: 9, seqs: ['5'] } }),
    ])).toEqual([])
  })
})

describe('isWithdrawnSeq (T7 single-source property)', () => {
  it('membership equals host surface-suffix membership for arbitrary surfaces', () => {
    // Deterministic PRNG so any failure reproduces exactly.
    let seed = 0x2f6e2b1
    const rnd = (): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
    for (let trial = 0; trial < 200; trial++) {
      // An ordered surface drawn from seqs 0..80; each cut's withdrawn set is
      // a suffix of it — the host-side definition in `planRewind`.
      const surface: number[] = []
      for (let seq = 0; seq <= 80; seq++) if (rnd() < 0.35) surface.push(seq)
      if (surface.length < 2) continue
      const cuts: RewindCut[] = []
      const expected = new Set<number>()
      const cutCount = 1 + Math.floor(rnd() * 2)
      for (let c = 0; c < cutCount; c++) {
        const idx = Math.floor(rnd() * surface.length)
        const seqs = surface.slice(idx)
        cuts.push({ target: seqs[0]!, marker: 100 + c, seqs })
        for (const seq of seqs) expected.add(seq)
      }
      for (let anchor = 0; anchor <= 100; anchor++) {
        expect(isWithdrawnSeq(anchor, cuts)).toBe(expected.has(anchor))
      }
    }
  })
})

describe('rewind-marker Definition', () => {
  const event = {
    type: 'user/message',
    seq: 20,
    data: {
      id: 'm1',
      source: { kind: 'dsh-rewind' },
      content: [],
    },
    surfaceOp: { op: 'replace' },
    sourceEventSeqs: [5, 6],
  }
  const definition = rewindMarkerDefinition()

  it('matches only this plugin marker shape', () => {
    const match = definition.match['user/message']
    expect(match(event)).toEqual({ id: 'm1', role: 'start' })
    // Content is not the distinguishing fact; the producer source is.
    expect(match({ ...event, data: { ...event.data, content: [{ type: 'text', text: 'other' }] } })).toEqual({ id: 'm1', role: 'start' })
    expect(match({ ...event, data: { ...event.data, source: { kind: 'user' } } })).toBeNull()
    expect(match({ ...event, surfaceOp: { op: 'append' } })).toBeNull()
    expect(match({ ...event, sourceEventSeqs: [] })).toBeNull()
    expect(match({ ...event, data: { ...event.data, id: '' } })).toBeNull()
  })

  it('publishes one hidden node carrying the durable cut', () => {
    const state = definition.start({}, { event })
    const view = definition.buildViewNode({ state, start: { event } })
    expect(view).toMatchObject({
      kind: 'context',
      id: 'm1',
      target: 'chat',
      anchorSeq: 20,
      location: { kind: 'session' },
      data: { rewind: { target: 5, marker: 20, seqs: [5, 6] } },
      visibility: 'hidden',
    })
    expect(view?.key).toBe(`${REWIND_MARKER_KIND.length}:${REWIND_MARKER_KIND}m1`)
  })

  it('EC-L4: start fails soft on a malformed event instead of throwing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const state = definition.start({}, { event: { ...event, sourceEventSeqs: [] } })
      expect(state).toEqual({ target: -1, marker: 20, seqs: [] })
      expect(definition.start({}, null)).toEqual({ target: -1, marker: -1, seqs: [] })
      expect(definition.start({}, { event: { ...event, sourceEventSeqs: ['5'] } }).seqs).toEqual([])
      // The sentinel contributes no cut, so it hides nothing by membership.
      expect(rewindCutsOf([node('fx', 'context', 20, { rewind: state })])).toEqual([])
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})

describe('RewindVisibilityBuilder', () => {
  it('hides the span and the retired command row, leaving `rewind` rows alone', () => {
    const builder = new RewindVisibilityBuilder(new FakeBuilder())
    const live = node('cmd0', 'command', 41, {
      kind: 'command', seq: 41, time: 0, commandId: 'cmd0', name: 'rewind',
      args: '@5 chat', outcome: { kind: 'success', text: 'done' },
    })
    const legacy = node('cmd-legacy', 'command', 42, {
      kind: 'command', seq: 42, time: 0, commandId: 'cmd-legacy', name: RETIRED_REWIND_COMMAND,
      args: '@5 chat', outcome: { kind: 'success', text: 'done' },
    })
    const snapshot = builder.replace({ nodes: [...baseNodes(), marker('m1', 20, 5, [5, 6]), command('cmd1', 40, 40, 5, 20), live, legacy], timeline }) as {
      order: readonly string[]
      nodes: Map<string, Node>
    }
    // Only the retired engine row is hidden by name.
    expect(snapshot.order).toEqual(['p2', 'u2', 'a2', 'cmd0'])
    expect(snapshot.nodes.get('u1')?.visibility).toBe('hidden')
    expect(snapshot.nodes.get('p1')?.visibility).toBe('hidden')
    expect(snapshot.nodes.get('m1')?.visibility).toBe('hidden')
    expect(snapshot.nodes.get('cmd1')?.visibility).toBe('hidden')
    expect(snapshot.nodes.get('cmd0')?.visibility).toBe('visible')
    expect(snapshot.nodes.get('cmd-legacy')?.visibility).toBe('hidden')
    // The data stays readable for composer refill.
    expect((snapshot.nodes.get('u1')?.data as { content: Array<{ text: string }> }).content[0]?.text).toBe('u1')
  })

  it('recomputes all nodes when a later cut appears through apply', () => {
    const builder = new RewindVisibilityBuilder(new FakeBuilder())
    builder.replace({ nodes: [...baseNodes(), marker('m1', 20, 5, [5, 6])], timeline })
    const snapshot = builder.apply({
      upserts: [marker('m2', 45, 35, [35, 36])],
      timeline,
    }) as { order: readonly string[]; nodes: Map<string, Node> }
    expect(snapshot.order).toEqual([])
    expect(snapshot.nodes.get('u1')?.visibility).toBe('hidden')
    expect(snapshot.nodes.get('u2')?.visibility).toBe('hidden')
  })

  it('hides a content-only upsert that lands on a withdrawn member', () => {
    const builder = new RewindVisibilityBuilder(new FakeBuilder())
    builder.replace({ nodes: [...baseNodes(), marker('m1', 20, 5, [5, 6])], timeline })
    const snapshot = builder.apply({
      upserts: [assistant('a1b', 6, 1, 1)],
      timeline,
    }) as { order: readonly string[]; nodes: Map<string, Node> }
    expect(snapshot.order).toEqual(['p2', 'u2', 'a2'])
    expect(snapshot.nodes.get('a1b')?.visibility).toBe('hidden')
  })

  it('hides a node contained by either of two cuts', () => {
    const builder = new RewindVisibilityBuilder(new FakeBuilder())
    const nodes = [...baseNodes(), marker('m1', 40, 5, [5, 6]), marker('m2', 50, 20, [30, 35, 36])]
    nodes.push(user('u30', 30, 2, 30))
    const snapshot = builder.replace({ nodes, timeline }) as { order: readonly string[] }
    expect(snapshot.order).not.toContain('u30')
  })

  it('EC-M6: a non-member node between the cut endpoints stays visible (membership, not the interval)', () => {
    const builder = new RewindVisibilityBuilder(new FakeBuilder())
    // A compaction-checkpoint context node anchored at seq 8 sits inside the
    // [7, 10] endpoint interval but was never a surface member at commit
    // time, so the host-side member set did not withdraw it. The interval
    // reading hid it; the member-set reading keeps it visible.
    const nodes: Node[] = [
      turnProcess('p1', 0.9, 1, 1),
      user('u1', 5, 1, 1),
      assistant('a1', 6, 1, 1),
      node('cs', 'context', 8, { seq: 8, time: 0, content: [], source: { kind: 'compaction' } }),
      turnProcess('p2', 6.9, 2, 7),
      user('u2', 7, 2, 7),
      assistant('a2', 9, 2, 7),
      marker('m', 10, 7, [7, 9]),
    ]
    const snapshot = builder.replace({ nodes, timeline }) as {
      order: readonly string[]
      nodes: Map<string, Node>
    }
    expect(snapshot.order).toEqual(['p1', 'u1', 'a1', 'cs'])
    expect(snapshot.nodes.get('cs')?.visibility).toBe('visible')
    expect(snapshot.nodes.get('u2')?.visibility).toBe('hidden')
    expect(snapshot.nodes.get('a2')?.visibility).toBe('hidden')
  })
})

describe('installChatViewVisibility', () => {
  it('patches the chat definition, rebuilds open sessions, and restores on dispose', () => {
    const definition = { target: 'chat', create: () => new FakeBuilder() }
    const unsubscribe = vi.fn()
    const rebuild = vi.fn()
    const unregisterMarker = vi.fn()
    const registerMarker = vi.fn(() => unregisterMarker)
    const ui = {
      views: {
        entries: () => [definition],
        subscribe: () => unsubscribe,
      },
      events: { register: registerMarker },
      binding: () => ({ rebuild }),
    }
    const sessions = {
      list: {
        getSnapshot: () => ({
          ids: ['s1'],
          byId: { s1: { retainedBy: { mainView: 1 } } },
        }),
      },
    }
    let dispose: (() => void) | undefined
    const ctx = {
      get: (name: string) => name === 'uiConversation' ? ui : undefined,
      effect: (execute: () => (() => void) | void) => {
        const cleanup = execute()
        if (typeof cleanup === 'function') dispose = cleanup
        return cleanup
      },
      sessions,
    }
    installChatViewVisibility(ctx as never)
    expect(rebuild).toHaveBeenCalledTimes(1)
    expect(registerMarker).toHaveBeenCalledTimes(1)
    expect(definition.create()).toBeInstanceOf(RewindVisibilityBuilder)

    dispose?.()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(unregisterMarker).toHaveBeenCalledTimes(1)
    expect(definition.create()).toBeInstanceOf(FakeBuilder)
  })
})
