/** The receive buffer the UDP sockets that carry live media ask the OS for. */
import type { Socket } from "node:dgram";
import type { Logger } from "../core/logger.js";

/**
 * The receive buffer a media socket asks the OS for.
 *
 * A station sends a keyframe as one burst, up to 161 video datagrams of 1074 bytes within 10 ms. The Linux
 * default buffer of 212992 bytes drops part of such a burst before the socket is read, and the frames those
 * datagrams belong to arrive incomplete. 4 MiB queues many
 * such bursts, so a keyframe survives the event loop being busy elsewhere for a moment.
 */
const RECEIVE_BUFFER_BYTES = 4 * 1024 * 1024;

/**
 * Ask the OS for {@link RECEIVE_BUFFER_BYTES} on a bound socket. Whether it was granted; a lower grant is logged at
 * debug and a refusal at warn, after `label`.
 *
 * The request is made here rather than through `createSocket`'s `recvBufferSize`: Node applies that option
 * inside the bind callback, where a refusal is thrown out of reach of the caller and ends the process.
 */
export function requestReceiveBuffer(socket: Socket, label: string, logger: Logger): boolean {
  let granted: number;
  try {
    socket.setRecvBufferSize(RECEIVE_BUFFER_BYTES);
    granted = socket.getRecvBufferSize();
  } catch {
    granted = 0;
  }
  if (granted >= RECEIVE_BUFFER_BYTES) return true;
  const [level, outcome] =
    granted > 0 ? (["debug", ` (granted ${granted})`] as const) : (["warn", " (request refused)"] as const);
  logger[level](
    `${label} UDP receive buffer below the ${RECEIVE_BUFFER_BYTES} bytes requested` +
      outcome +
      `; live video can lose keyframes. Raise the OS limit (net.core.rmem_max on Linux, ` +
      `kern.ipc.maxsockbuf on BSD) to at least ${RECEIVE_BUFFER_BYTES}.`,
  );
  return false;
}
