import aws4 from 'aws4';
import type { UploadDescriptor } from '@vicoop-bridge/protocol';

// The endpoint and credentials belong to the configured S3-compatible provider.
export class AttachmentStore {
  private constructor(
    private readonly endpoint: URL,
    private readonly bucket: string,
    private readonly region: string,
    private readonly credentials: { accessKeyId: string; secretAccessKey: string },
  ) {}

  static configured(env: NodeJS.ProcessEnv) {
    const flyTigris = env.VICOOP_ATTACHMENT_PROVIDER === 'tigris';
    const bucket = flyTigris ? env.BUCKET_NAME : env.VICOOP_ATTACHMENT_BUCKET;
    if (!bucket && !flyTigris) return undefined;
    const endpoint = flyTigris ? env.AWS_ENDPOINT_URL_S3 : env.VICOOP_ATTACHMENT_ENDPOINT;
    const accessKeyId = flyTigris ? env.AWS_ACCESS_KEY_ID : env.VICOOP_ATTACHMENT_ACCESS_KEY;
    const secretAccessKey = flyTigris ? env.AWS_SECRET_ACCESS_KEY : env.VICOOP_ATTACHMENT_SECRET_KEY;
    const region = flyTigris ? env.AWS_REGION || 'auto' : env.VICOOP_ATTACHMENT_REGION || 'us-east-1';
    if (!bucket || !endpoint || !accessKeyId || !secretAccessKey)
      throw new Error(flyTigris ? 'Missing Fly Tigris bucket, endpoint or access keys' :
        'Set VICOOP_ATTACHMENT_ENDPOINT, VICOOP_ATTACHMENT_ACCESS_KEY and VICOOP_ATTACHMENT_SECRET_KEY for managed attachments');
    const url = new URL(endpoint);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.username || url.password || url.search || url.hash ||
        (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')))
      throw new Error('Use an HTTPS attachment endpoint or an HTTP loopback endpoint for local testing');
    if (!/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(bucket))
      throw new Error('Expected a path-style bucket name in VICOOP_ATTACHMENT_BUCKET');
    return new AttachmentStore(url, bucket, region, { accessKeyId, secretAccessKey });
  }

  private sign(method: string, id: string, expires: number, headers: Record<string, string> = {}) {
    const path = this.endpoint.pathname.replace(/\/$/, '') + '/' + this.bucket + '/attachments/' + encodeURIComponent(id);
    const request = {
      method, host: this.endpoint.host, path: path + '?X-Amz-Expires=' + expires,
      service: 's3', region: this.region, signQuery: true, headers,
      extraHeadersToInclude: { 'content-length': true, 'if-none-match': true },
    };
    return this.endpoint.origin + aws4.sign(request, this.credentials).path;
  }

  upload(id: string, file: UploadDescriptor, expires: number) {
    const headers = {
      'content-type': file.mediaType, 'content-length': String(file.size),
      'if-none-match': '*', 'x-amz-checksum-sha256': Buffer.from(file.sha256, 'hex').toString('base64'),
    };
    return { uploadUrl: this.sign('PUT', id, expires, headers), headers };
  }

  download(id: string, expires: number) { return this.sign('GET', id, expires); }

  private async request(method: 'HEAD' | 'DELETE', id: string, headers: Record<string, string> = {}) {
    const response = await fetch(this.sign(method, id, 60, headers), {
      method, headers, redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error('Attachment store returned HTTP ' + response.status);
    return response.headers;
  }

  async matches(id: string, size: number, sha256: string) {
    const headers = await this.request('HEAD', id, { 'x-amz-checksum-mode': 'ENABLED' });
    return headers.get('content-length') === String(size)
      && headers.get('x-amz-checksum-sha256') === Buffer.from(sha256, 'hex').toString('base64');
  }

  async remove(id: string) { await this.request('DELETE', id); }
}
