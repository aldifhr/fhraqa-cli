export { LocalSessionBridge } from "./bridge.js";
export {
  actionNameSchema,
  actionResultSchema,
  browserActionSchema,
  clientMessageSchema,
  decodeMessage,
  encodeMessage,
  pageSnapshotSchema,
  protocolMessageSchema,
  serverMessage,
  serverMessageSchema,
  sessionDescriptorSchema,
  sessionEventSchema,
  sessionRoleSchema,
  sessionStatusSchema,
  HTTP_ROUTES,
} from "./protocol.js";
export type { ClientMessage, HttpRoute, ProtocolMessage, ServerMessage } from "./protocol.js";
export { startSessionServer } from "./server.js";
export type { SessionServerOptions } from "./server.js";
export type * from "./types.js";
