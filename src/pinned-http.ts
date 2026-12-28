import net from "node:net";
import tls from "node:tls";

/**
 * One HTTP/1.1 request to an address that was checked before. `node:https` and `fetch` of Bun cannot be used for this: they
 * send a request through `HTTPS_PROXY` whatever `agent`, `lookup` or `createConnection` say (seen with Bun 1.3.14), and then
 * somebody else resolves the name once more and gets the credentials. Here the socket goes to `dialIp` and nowhere else.
 */

export interface PinnedRequest {
  url: URL;
  method: "GET" | "HEAD";
  /** `Host`, `Connection` and `Accept-Encoding` are set here. */
  headers: Record<string, string>;
  /** An address of `url.hostname`. The certificate has to be one for the name. */
  dialIp: string;
  timeoutMs: number;
  /** Of the body. With more the connection is closed. */
  maxBytes: number;
  /** Certificates to trust instead of the usual ones, in tests. */
  ca?: string;
}
export interface PinnedResponse {
  status: number;
  /** By small letters. A header that is there twice has both values, with a comma. */
  headers: Record<string, string>;
  body: Buffer;
}

const MAX_HEAD_BYTES = 32 * 1024;
const MAX_CHUNK_LINE = 256;

/** Reads a body as its head says it is written. `push` returns true once it is complete. */
class BodyReader {
  private readonly parts: Buffer[] = [];
  private bytes = 0;
  private rest = Buffer.alloc(0);
  /** Of the chunk that is being read. Null: its size comes next. */
  private left: number | null = null;
  private inTrailer = false;

  constructor(private readonly how: { chunked: boolean; length: number | null }, private readonly maxBytes: number) {
    if ((how.length ?? 0) > maxBytes) this.tooLarge();
  }
  private tooLarge(): never {
    throw new Error(`the answer has more than the ${this.maxBytes} bytes that are allowed`);
  }
  private keep(data: Buffer): void {
    this.bytes += data.length;
    if (this.bytes > this.maxBytes) this.tooLarge();
    if (data.length > 0) this.parts.push(data);
  }
  get body(): Buffer {
    return Buffer.concat(this.parts);
  }
  /** Whether a closed connection is the end of the body, and not in the middle of it. */
  get endsWithConnection(): boolean {
    return !this.how.chunked && this.how.length === null;
  }
  push(data: Buffer): boolean {
    if (!this.how.chunked) {
      const { length } = this.how;
      this.keep(length === null ? data : data.subarray(0, length - this.bytes));
      return length !== null && this.bytes >= length;
    }
    this.rest = Buffer.concat([this.rest, data]);
    for (;;) {
      if (this.left !== null) {
        if (this.left > 0) {
          const part = this.rest.subarray(0, this.left);
          this.keep(part);
          this.left -= part.length;
          this.rest = this.rest.subarray(part.length);
          if (this.left > 0) return false;
        }
        if (this.rest.length < 2) return false;
        if (this.rest[0] !== 0x0d || this.rest[1] !== 0x0a) throw new Error("the answer has a chunk without its end");
        this.rest = this.rest.subarray(2);
        this.left = null;
      }
      const end = this.rest.indexOf("\r\n");
      if (end === -1) {
        if (this.rest.length > MAX_CHUNK_LINE) throw new Error("the answer has a chunk that cannot be read");
        return false;
      }
      const line = this.rest.subarray(0, end).toString("latin1");
      if (end > MAX_CHUNK_LINE) throw new Error("the answer has a chunk that cannot be read");
      this.rest = this.rest.subarray(end + 2);
      if (this.inTrailer) {
        if (line === "") return true;
        continue;
      }
      const [, size] = /^([0-9a-f]{1,8})[ \t]*(?:;.*)?$/i.exec(line) ?? [];
      if (!size) throw new Error("the answer has a chunk that cannot be read");
      const bytes = Number.parseInt(size, 16);
      if (bytes === 0) this.inTrailer = true;
      else if (this.bytes + bytes > this.maxBytes) this.tooLarge();
      else this.left = bytes;
    }
  }
}

function parseHead(text: string): { status: number; headers: Record<string, string> } {
  const [statusLine, ...lines] = text.split("\r\n");
  const [, status] = /^HTTP\/1\.[01] ([1-5]\d\d)(?: .*)?$/.exec(statusLine) ?? [];
  if (!status) throw new Error("the answer is no HTTP/1.1");
  const headers: Record<string, string> = Object.create(null);
  for (const line of lines) {
    const [, name, value] = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*(.*?)[ \t]*$/.exec(line) ?? [];
    if (!name || /[\0\r\n]/.test(value)) throw new Error("the answer has a header that cannot be read");
    const key = name.toLowerCase();
    if (key === "content-length" && headers[key] !== undefined && headers[key] !== value) throw new Error("the answer says twice how long it is");
    headers[key] = headers[key] === undefined || key === "content-length" ? value : `${headers[key]}, ${value}`;
  }
  return { status: Number(status), headers };
}

function readerFor({ status, headers }: { status: number; headers: Record<string, string> }, method: string, maxBytes: number): BodyReader | null {
  if (method === "HEAD" || status === 204 || status === 304) return null;
  const encoding = headers["transfer-encoding"]?.toLowerCase();
  if (encoding !== undefined && encoding !== "chunked") throw new Error(`the answer has the transfer encoding '${encoding.slice(0, 40)}'`);
  const length = headers["content-length"];
  if (length !== undefined && !/^\d{1,15}$/.test(length)) throw new Error("the answer has a length that cannot be read");
  return new BodyReader({ chunked: encoding !== undefined, length: encoding !== undefined || length === undefined ? null : Number(length) }, maxBytes);
}

/** Never follows a redirect: whether that may be followed is for the caller to say. */
export async function requestPinned(request: PinnedRequest): Promise<PinnedResponse> {
  const { url, method, dialIp, timeoutMs, maxBytes } = request;
  const isTls = url.protocol === "https:";
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const target = { host: dialIp, port: Number(url.port) || (isTls ? 443 : 80) };
  for (const [name, value] of Object.entries(request.headers)) if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || !/^[\t\x20-\x7e\x80-\xff]*$/.test(value)) throw new Error(`the header '${name}' cannot be sent`);
  const headers = { ...request.headers, Host: url.host, Connection: "close", "Accept-Encoding": "identity" };
  const head = `${method} ${url.pathname}${url.search} HTTP/1.1\r\n${Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join("")}\r\n`;

  return new Promise<PinnedResponse>((resolve, reject) => {
    // `rejectUnauthorized` is said here, because a `.env` with NODE_TLS_REJECT_UNAUTHORIZED=0 would switch it off otherwise
    const socket = isTls
      ? tls.connect({ ...target, ...(net.isIP(hostname) ? {} : { servername: hostname }), rejectUnauthorized: true, ALPNProtocols: ["http/1.1"], ...(request.ca ? { ca: request.ca } : {}) })
      : net.connect(target);
    let isSettled = false;
    const settle = (finish: () => void): void => {
      if (isSettled) return;
      isSettled = true;
      clearTimeout(timer);
      socket.destroy();
      finish();
    };
    const fail = (err: unknown): void => settle(() => reject(err instanceof Error ? err : new Error(String(err))));
    const timer = setTimeout(() => fail(new Error(`no complete answer after ${timeoutMs} ms`)), timeoutMs);

    let received = Buffer.alloc(0);
    let answer: { status: number; headers: Record<string, string> } | undefined;
    let body: BodyReader | null = null;
    const done = (): void => settle(() => resolve({ ...answer!, body: body?.body ?? Buffer.alloc(0) }));
    const onData = (chunk: Buffer): void => {
      let data = chunk;
      while (!answer) {
        received = Buffer.concat([received, data]);
        const end = received.indexOf("\r\n\r\n");
        if (end > MAX_HEAD_BYTES || (end === -1 && received.length > MAX_HEAD_BYTES)) throw new Error("the answer has too many headers");
        if (end === -1) return;
        const parsed = parseHead(received.subarray(0, end).toString("latin1"));
        data = received.subarray(end + 4);
        received = Buffer.alloc(0);
        if (parsed.status < 200) {
          if (parsed.status === 101) throw new Error("the server wants to speak another protocol");
          if (data.length === 0) return;
          continue;
        }
        answer = parsed;
        body = readerFor(parsed, method, maxBytes);
        if (!body) return done();
      }
      if (body!.push(data)) done();
    };
    socket.on("data", (chunk: Buffer) => {
      if (isSettled) return;
      try {
        onData(chunk);
      } catch (err) {
        fail(err);
      }
    });
    socket.on("error", fail);
    socket.once("close", () => (answer && body?.endsWithConnection ? done() : fail(new Error("the connection was closed before the answer was complete"))));
    socket.once(isTls ? "secureConnect" : "connect", () => {
      if (isTls && !(socket as tls.TLSSocket).authorized) return fail(new Error(`the certificate is not one for ${hostname}`));
      socket.write(head);
    });
  });
}
