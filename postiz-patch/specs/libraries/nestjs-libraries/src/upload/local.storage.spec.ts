jest.mock('file-type', () => ({ fileTypeFromBuffer: jest.fn() }), { virtual: true });
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { LocalStorage } from './local.storage';
import { UnsafeFilePathError } from './upload.interface';

describe('LocalStorage.removeFile', () => {
  const originalFrontend = process.env.FRONTEND_URL;
  let root: string;
  let uploads: string;
  let outside: string;
  let storage: LocalStorage;

  beforeEach(() => {
    process.env.FRONTEND_URL = 'https://postiz.example.com';
    root = mkdtempSync(join(tmpdir(), 'postiz-storage-'));
    uploads = join(root, 'uploads');
    outside = join(root, 'outside.mp4');
    mkdirSync(join(uploads, '2026/11/30'), { recursive: true });
    writeFileSync(outside, 'keep me');
    storage = new LocalStorage(uploads);
  });

  afterEach(() => {
    process.env.FRONTEND_URL = originalFrontend;
    rmSync(root, { recursive: true, force: true });
  });

  it('removes the file behind a public URL', async () => {
    const file = join(uploads, '2026/11/30/a.mp4');
    writeFileSync(file, 'video');
    await storage.removeFile(
      'https://postiz.example.com/uploads/2026/11/30/a.mp4'
    );
    expect(existsSync(file)).toBe(false);
  });

  it('removes a file given by its filesystem path', async () => {
    const file = join(uploads, '2026/11/30/b.mp4');
    writeFileSync(file, 'video');
    await storage.removeFile(file);
    expect(existsSync(file)).toBe(false);
  });

  it('ignores a query string on the public URL', async () => {
    const file = join(uploads, '2026/11/30/c.mp4');
    writeFileSync(file, 'video');
    await storage.removeFile(
      'https://postiz.example.com/uploads/2026/11/30/c.mp4?x=1'
    );
    expect(existsSync(file)).toBe(false);
  });

  it('resolves when the file is already missing', async () => {
    await expect(
      storage.removeFile(
        'https://postiz.example.com/uploads/2026/11/30/missing.mp4'
      )
    ).resolves.toBeUndefined();
  });

  it('refuses a URL on another host, even with an /uploads path', async () => {
    const file = join(uploads, '2026/11/30/d.mp4');
    writeFileSync(file, 'video');
    await expect(
      storage.removeFile('https://evil.example.com/uploads/2026/11/30/d.mp4')
    ).rejects.toBeInstanceOf(UnsafeFilePathError);
    expect(existsSync(file)).toBe(true);
  });

  it('refuses traversal out of the upload directory', async () => {
    await expect(
      storage.removeFile(
        'https://postiz.example.com/uploads/../outside.mp4'
      )
    ).rejects.toBeInstanceOf(UnsafeFilePathError);
    await expect(
      storage.removeFile(join(uploads, '..', 'outside.mp4'))
    ).rejects.toBeInstanceOf(UnsafeFilePathError);
    expect(existsSync(outside)).toBe(true);
  });

  it('refuses an arbitrary path and the upload directory itself', async () => {
    await expect(storage.removeFile('/etc/passwd')).rejects.toBeInstanceOf(
      UnsafeFilePathError
    );
    await expect(storage.removeFile(uploads)).rejects.toBeInstanceOf(
      UnsafeFilePathError
    );
  });

  it('propagates a real filesystem failure', async () => {
    // unlinking a directory is an error that is not "already gone"
    await expect(
      storage.removeFile(join(uploads, '2026/11/30'))
    ).rejects.toMatchObject({ code: expect.stringMatching(/EISDIR|EPERM/) });
  });
});
