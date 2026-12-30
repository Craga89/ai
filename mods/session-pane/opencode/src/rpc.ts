import { Rpc } from '@opencode/plugin/rpc'

const input = {
  type: 'object',
  properties: { sessionID: { type: 'string' } },
  required: ['sessionID'],
  additionalProperties: false,
} as const

export const SessionPane = Rpc.define({
  id: 'session-pane',
  methods: {
    /** The last known snapshot, at once. Starts a refresh when it is missing or stale; `updated` follows. */
    snapshot: { input, output: { type: 'object' } },
    /** Refreshes now and answers the new snapshot. */
    refresh: { input, output: { type: 'object' } },
    /** Writes a new summary and answers the new snapshot. */
    summarise: { input, output: { type: 'object' } },
    /** Splits (or opens a tab in) Warp at the session's folder, on the server's machine. */
    warp: {
      input,
      output: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'], additionalProperties: false },
    },
  },
  events: {
    updated: {
      schema: {
        type: 'object',
        properties: { sessionID: { type: 'string' } },
        required: ['sessionID'],
        additionalProperties: false,
      },
    },
  },
})
