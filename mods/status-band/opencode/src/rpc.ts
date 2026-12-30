import { Rpc } from '@opencode/plugin/rpc'

const session = {
  type: 'object',
  properties: { sessionID: { type: 'string' } },
  required: ['sessionID'],
  additionalProperties: false,
} as const

export const StatusBand = Rpc.define({
  id: 'status-band',
  methods: {
    /** The session's status. The pull request is looked up again when the last answer is old. */
    status: { input: session, output: { type: 'object' } },
  },
  events: {
    updated: { schema: session },
  },
})
