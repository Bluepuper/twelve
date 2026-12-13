// A receive-only browser feed. Commands use HTTP; clients can send WebSocket
// control frames only. Bound both incoming control frames and queued writes.
import { createHash } from 'node:crypto'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_QUEUED = 16 * 1024 * 1024

function frame(opcode, payload) {
  const n = payload.length
  const header = Buffer.alloc(n < 126 ? 2 : n <= 65535 ? 4 : 10)
  header[0] = 0x80 | opcode
  header[1] = n < 126 ? n : n <= 65535 ? 126 : 127
  if (header.length === 4) header.writeUInt16BE(n, 2)
  if (header.length === 10) header.writeBigUInt64BE(BigInt(n), 2)
  return Buffer.concat([header, payload])
}

export function acceptSocket(request, socket, head, onClose) {
  const key = request.headers['sec-websocket-key']
  if (request.method !== 'GET' || request.headers.upgrade?.toLowerCase() !== 'websocket'
      || request.headers['sec-websocket-version'] !== '13' || !/^[a-zA-Z0-9+/]{22}==$/.test(key)) {
    socket.destroy()
    return
  }
  const accept = createHash('sha1').update(key + GUID).digest('base64')
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
    + 'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n')

  let closed = false
  function close(code = 1000) {
    if (closed) return
    closed = true
    const payload = Buffer.alloc(2)
    payload.writeUInt16BE(code)
    socket.end(frame(8, payload))
    socket.setTimeout(1000, () => socket.destroy())
  }
  let pending = Buffer.alloc(0)
  function receive(data) {
    pending = pending.length ? Buffer.concat([pending, data]) : data
    while (!closed && pending.length >= 2) {
      const opcode = pending[0] & 15
      const n = pending[1] & 127
      if ((pending[0] & 0xf0) !== 0x80 || !(pending[1] & 128) || n > 125
          || ![8, 9, 10].includes(opcode) || (opcode === 8 && n === 1)) {
        return close(1002)
      }
      if (pending.length < n + 6) return
      if (opcode === 8) return close()
      if (opcode === 9) {
        const pong = Buffer.alloc(n)
        for (let i = 0; i < n; i++) pong[i] = pending[6 + i] ^ pending[2 + i % 4]
        socket.write(frame(10, pong))
      }
      pending = pending.subarray(n + 6)
    }
  }
  socket.on('data', receive)
  socket.on('error', () => socket.destroy())
  socket.on('end', () => socket.end())
  socket.on('close', () => {
    closed = true
    onClose()
  })
  if (head.length) receive(head)
  return {
    send(value) {
      if (closed || socket.destroyed) return
      if (socket.writableLength > MAX_QUEUED) return socket.destroy()
      socket.write(frame(1, Buffer.from(JSON.stringify(value))))
    },
    close,
    destroy() { socket.destroy() },
  }
}
