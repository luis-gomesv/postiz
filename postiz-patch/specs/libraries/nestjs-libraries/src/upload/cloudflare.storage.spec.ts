jest.mock('file-type', () => ({ fileTypeFromBuffer: jest.fn() }), { virtual: true });
import { CloudflareStorage } from './cloudflare.storage';
import { UnsafeFilePathError } from './upload.interface';

const send = jest.fn();
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation(() => ({
    send: (...args: unknown[]) => send(...args),
    middlewareStack: { add: jest.fn() },
  })),
  PutObjectCommand: jest.fn(),
  GetObjectCommand: jest.fn(),
  DeleteObjectCommand: jest
    .fn()
    .mockImplementation((input) => ({ type: 'delete', input })),
}));
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: jest.fn() }));
jest.mock('@aws-sdk/lib-storage', () => ({ Upload: jest.fn() }));
jest.mock('@gitroom/nestjs-libraries/dtos/webhooks/webhook.url.validator', () => ({
  isSafePublicHttpsUrl: jest.fn(),
}));
jest.mock('@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher', () => ({
  ssrfSafeDispatcher: {},
}));

describe('CloudflareStorage.removeFile', () => {
  const storage = new CloudflareStorage(
    'acc',
    'key',
    'secret',
    'auto',
    'bucket',
    'https://media.example.com'
  );

  beforeEach(() => send.mockReset().mockResolvedValue({}));

  it('deletes the key behind a URL of the bucket', async () => {
    await storage.removeFile('https://media.example.com/abc123.mp4');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].input).toEqual({
      Bucket: 'bucket',
      Key: 'abc123.mp4',
    });
  });

  it('deletes a bare key', async () => {
    await storage.removeFile('abc123.mp4');
    expect(send.mock.calls[0][0].input.Key).toBe('abc123.mp4');
  });

  it('refuses a URL on another host instead of deleting its last segment', async () => {
    await expect(
      storage.removeFile('https://evil.example.com/abc123.mp4')
    ).rejects.toBeInstanceOf(UnsafeFilePathError);
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses nested or traversal keys', async () => {
    for (const bad of ['a/b.mp4', '..', 'https://media.example.com/a/b.mp4']) {
      await expect(storage.removeFile(bad)).rejects.toBeInstanceOf(
        UnsafeFilePathError
      );
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('propagates a storage failure', async () => {
    send.mockRejectedValue(new Error('AccessDenied'));
    await expect(storage.removeFile('abc123.mp4')).rejects.toThrow(
      'AccessDenied'
    );
  });
});
