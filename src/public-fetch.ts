const limit = 1024 * 1024;

export async function readPublicBody(response: Response): Promise<string> {
  if (!response.ok || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw Error(response.ok ? 'Public source exceeds 1 MiB.' : `HTTP ${response.status}.`);
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (response.body) for await (const chunk of response.body) {
    length += chunk.length;
    if (length > limit) throw Error('Public source exceeds 1 MiB.');
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,length));
}
