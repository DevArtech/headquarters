/**
 * Just enough MQTT 3.1.1 for the Bambu printer's local broker: CONNECT, SUBSCRIBE, PUBLISH at QoS 0, PINGREQ and
 * DISCONNECT out; CONNACK, SUBACK, PUBLISH and PINGRESP in. No dependency, so nothing new to install, and the packets
 * are plain functions the tests check byte by byte.
 */

const str = (s: string) => {
  const b = Buffer.from(s, "utf8");
  const len = Buffer.alloc(2);
  len.writeUInt16BE(b.length);
  return Buffer.concat([len, b]);
};

export function remainingLength(n: number): Buffer {
  const out: number[] = [];
  do {
    let byte = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) byte |= 0x80;
    out.push(byte);
  } while (n > 0);
  return Buffer.from(out);
}

const packet = (first: number, body: Buffer) => Buffer.concat([Buffer.from([first]), remainingLength(body.length), body]);

export function connectPacket(o: { clientId: string; username: string; password: string; keepAlive: number }): Buffer {
  const head = Buffer.concat([str("MQTT"), Buffer.from([4, 0xc2]), Buffer.from([(o.keepAlive >> 8) & 0xff, o.keepAlive & 0xff])]);
  return packet(0x10, Buffer.concat([head, str(o.clientId), str(o.username), str(o.password)]));
}

export function subscribePacket(packetId: number, topic: string): Buffer {
  return packet(0x82, Buffer.concat([Buffer.from([(packetId >> 8) & 0xff, packetId & 0xff]), str(topic), Buffer.from([0])]));
}

export function publishPacket(topic: string, payload: string | Buffer): Buffer {
  return packet(0x30, Buffer.concat([str(topic), Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8")]));
}

export const PINGREQ = Buffer.from([0xc0, 0]);
export const DISCONNECT = Buffer.from([0xe0, 0]);

export type MqttIn =
  | { type: "connack"; rc: number }
  | { type: "suback" }
  | { type: "publish"; topic: string; payload: Buffer }
  | { type: "pingresp" }
  | { type: "other"; code: number };

/** A stream parser: feed it bytes as they come, get whole packets back. Refuses a packet larger than maxBytes. */
export class MqttParser {
  private buf: Buffer = Buffer.alloc(0);
  constructor(private maxBytes = 4 * 1024 * 1024) {}

  push(chunk: Buffer): MqttIn[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: MqttIn[] = [];
    for (;;) {
      if (this.buf.length < 2) break;
      let len = 0, mult = 1, i = 1, done = false;
      for (; i < Math.min(this.buf.length, 5); i++) {
        const b = this.buf[i];
        len += (b & 0x7f) * mult;
        mult *= 128;
        if (!(b & 0x80)) {
          done = true;
          i++;
          break;
        }
      }
      if (!done) {
        if (this.buf.length >= 5) throw new Error("bad MQTT length");
        break;
      }
      if (len > this.maxBytes) throw new Error("MQTT packet too large");
      if (this.buf.length < i + len) break;
      const first = this.buf[0];
      const body = this.buf.subarray(i, i + len);
      this.buf = this.buf.subarray(i + len);
      const code = first >> 4;
      if (code === 2) out.push({ type: "connack", rc: body[1] ?? 255 });
      else if (code === 9) out.push({ type: "suback" });
      else if (code === 13) out.push({ type: "pingresp" });
      else if (code === 3) {
        const tlen = body.readUInt16BE(0);
        const topic = body.subarray(2, 2 + tlen).toString("utf8");
        const qos = (first >> 1) & 3;
        const start = 2 + tlen + (qos > 0 ? 2 : 0);
        out.push({ type: "publish", topic, payload: Buffer.from(body.subarray(start)) });
      } else out.push({ type: "other", code });
    }
    return out;
  }
}
