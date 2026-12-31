import { Rpc } from '@opencode/plugin/rpc'

const session = {
  type: 'object',
  properties: { sessionID: { type: 'string' } },
  required: ['sessionID'],
  additionalProperties: false,
} as const

const query = {
  ...session,
  properties: {
    ...session.properties,
    model: {
      type: 'object',
      properties: { providerID: { type: 'string' }, id: { type: 'string' }, variant: { type: 'string' } },
      required: ['providerID', 'id'],
      additionalProperties: false,
    },
  },
} as const

export const StatusBand = Rpc.define({
  id: 'status-band',
  methods: {
    /** The session's status, for the model picked in the prompt when it is given. The pull request is looked up again when the last answer is old. */
    status: { input: query, output: { type: 'object' } },
  },
  events: {
    updated: { schema: session },
  },
})
