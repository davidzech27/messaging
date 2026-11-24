/**
 * One HTTP/1.1 exchange over a raw TCP socket. Needed where `fetch` will not
 * let a test lie: a forged `Host` header, or a non-GET request with no
 * Content-Type at all.
 */
export interface RawHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export async function rawHttp(port: number, head: string[], body = ''): Promise<RawHttpResponse> {
  const lines = [...head];
  if (!lines.some((l) => /^connection:/i.test(l))) lines.push('Connection: close');
  if (body !== '' && !lines.some((l) => /^content-length:/i.test(l))) lines.push(`Content-Length: ${Buffer.byteLength(body)}`);
  const request = `${lines.join('\r\n')}\r\n\r\n${body}`;

  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('raw HTTP exchange timed out after 5 s')), 5000);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    void Bun.connect({
      hostname: '127.0.0.1',
      port,
      socket: {
        open: (socket) => {
          socket.write(request);
        },
        data: (_socket, chunk) => {
          chunks.push(Buffer.from(chunk));
        },
        close: done,
        end: done,
        error: (_socket, err) => {
          clearTimeout(timer);
          reject(err);
        },
        connectError: (_socket, err) => {
          clearTimeout(timer);
          reject(err);
        },
      },
    }).catch((err: unknown) => {
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error(String(err)));
    });
  });

  const text = Buffer.concat(chunks).toString('utf8');
  const split = text.indexOf('\r\n\r\n');
  const headText = split === -1 ? text : text.slice(0, split);
  const [statusLine = '', ...headerLines] = headText.split('\r\n');
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(statusLine)?.[1] ?? NaN);
  if (Number.isNaN(status)) throw new Error(`not an HTTP response: ${JSON.stringify(text.slice(0, 120))}`);
  const headers: Record<string, string> = {};
  for (const line of headerLines) {
    const colon = line.indexOf(':');
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { status, headers, body: split === -1 ? '' : text.slice(split + 4) };
}
