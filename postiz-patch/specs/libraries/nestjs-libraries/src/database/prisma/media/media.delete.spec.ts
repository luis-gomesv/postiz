import { NotFoundException } from '@nestjs/common';
import { UnsafeFilePathError } from '@gitroom/nestjs-libraries/upload/upload.interface';

const storage = { removeFile: jest.fn() };

jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({
  UploadFactory: {
    createStorage: () => storage,
    createProcessor: () => null,
  },
}));
jest.mock('@gitroom/nestjs-libraries/openai/openai.service', () => ({
  OpenaiService: class {},
}));
jest.mock('@gitroom/nestjs-libraries/openai/generation.error', () => ({
  generationError: jest.fn(),
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service',
  () => ({ SubscriptionService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/videos/video.manager', () => ({
  VideoManager: class {},
}));
jest.mock('@gitroom/backend/services/auth/permissions/permission.exception.class', () => ({
  AuthorizationActions: {},
  Sections: {},
  SubscriptionException: class {},
}));
jest.mock('nestjs-temporal-core', () => ({ TemporalService: class {} }));
jest.mock('@temporalio/common', () => ({ TypedSearchAttributes: class {} }));
jest.mock('@gitroom/nestjs-libraries/temporal/temporal.search.attribute', () => ({
  organizationId: 'organizationId',
}));
jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {},
}));
jest.mock('@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher', () => ({
  ssrfSafeDispatcher: {},
}));
jest.mock('@gitroom/nestjs-libraries/upload/custom.upload.validation', () => ({
  getMaxSize: jest.fn(),
  uploadStreamToStorage: jest.fn(),
}));

import { MediaService } from './media.service';
import { MediaRepository } from './media.repository';

const FILE = 'https://postiz.example.com/uploads/2026/11/30/video.mp4';
const THUMB = 'https://postiz.example.com/uploads/2026/11/30/thumb.jpg';

type Row = {
  id: string;
  organizationId: string;
  path: string;
  thumbnail: string | null;
  deletedAt: Date | null;
};

// A repository double that applies the same filters as the real queries, so
// the ownership rule is exercised through the service
function makeRepository(rows: Row[]) {
  return {
    getOwnedMedia: jest.fn(async (org: string, id: string) =>
      rows.find((r) => r.id === id && r.organizationId === org) || null
    ),
    isFileReferenced: jest.fn(async (path: string, exceptId: string) =>
      rows.some(
        (r) =>
          r.id !== exceptId &&
          !r.deletedAt &&
          (r.path === path || r.thumbnail === path)
      )
    ),
    deleteMedia: jest.fn(async (org: string, id: string) => {
      const row = rows.find((r) => r.id === id && r.organizationId === org)!;
      row.deletedAt = new Date();
      return row;
    }),
  };
}

function makeService(rows: Row[]) {
  const repo = makeRepository(rows);
  const service = new MediaService(
    repo as unknown as MediaRepository,
    {} as any,
    {} as any,
    {} as any,
    {} as any
  );
  return { service, repo };
}

describe('MediaService.deleteMedia', () => {
  let rows: Row[];

  beforeEach(() => {
    storage.removeFile.mockReset().mockResolvedValue(undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    rows = [
      {
        id: 'm1',
        organizationId: 'org-a',
        path: FILE,
        thumbnail: THUMB,
        deletedAt: null,
      },
    ];
  });

  afterEach(() => jest.restoreAllMocks());

  it('removes the stored file and its thumbnail, then soft-deletes the record', async () => {
    const { service, repo } = makeService(rows);
    await service.deleteMedia('org-a', 'm1');

    expect(storage.removeFile.mock.calls.map((c) => c[0])).toEqual([
      FILE,
      THUMB,
    ]);
    expect(repo.deleteMedia).toHaveBeenCalledWith('org-a', 'm1');
    expect(rows[0].deletedAt).not.toBeNull();
    // storage first: a failed record update never leaves a file behind
    expect(storage.removeFile.mock.invocationCallOrder[0]).toBeLessThan(
      repo.deleteMedia.mock.invocationCallOrder[0]
    );
  });

  it('refuses media of another organization without touching storage or the record', async () => {
    const { service, repo } = makeService(rows);
    await expect(service.deleteMedia('org-b', 'm1')).rejects.toBeInstanceOf(
      NotFoundException
    );
    await expect(service.deleteMedia('org-a', 'nope')).rejects.toBeInstanceOf(
      NotFoundException
    );
    expect(storage.removeFile).not.toHaveBeenCalled();
    expect(repo.deleteMedia).not.toHaveBeenCalled();
    expect(rows[0].deletedAt).toBeNull();
  });

  it('treats an already-missing file as deleted', async () => {
    // storage reports a missing object as success
    storage.removeFile.mockResolvedValue(undefined);
    const { service } = makeService(rows);
    await expect(service.deleteMedia('org-a', 'm1')).resolves.toBeDefined();
    expect(rows[0].deletedAt).not.toBeNull();
  });

  it('is idempotent: deleting again finishes the storage cleanup and keeps the deletion time', async () => {
    const { service, repo } = makeService(rows);
    await service.deleteMedia('org-a', 'm1');
    const deletedAt = rows[0].deletedAt;

    await expect(service.deleteMedia('org-a', 'm1')).resolves.toBeDefined();
    expect(storage.removeFile).toHaveBeenCalledTimes(4);
    expect(repo.deleteMedia).toHaveBeenCalledTimes(1);
    expect(rows[0].deletedAt).toBe(deletedAt);
  });

  it('keeps the record and reports an error when storage fails, and a retry converges', async () => {
    storage.removeFile.mockRejectedValueOnce(new Error('EACCES'));
    const { service, repo } = makeService(rows);

    await expect(service.deleteMedia('org-a', 'm1')).rejects.toMatchObject({
      status: 500,
    });
    expect(repo.deleteMedia).not.toHaveBeenCalled();
    expect(rows[0].deletedAt).toBeNull();
    // the thumbnail was still attempted
    expect(storage.removeFile).toHaveBeenCalledTimes(2);

    await expect(service.deleteMedia('org-a', 'm1')).resolves.toBeDefined();
    expect(rows[0].deletedAt).not.toBeNull();
  });

  it('does not remove an external thumbnail, but still deletes the media', async () => {
    rows[0].thumbnail = 'https://cdn.other.com/uploads/2026/11/30/thumb.jpg';
    storage.removeFile.mockImplementation(async (file: string) => {
      if (file !== FILE) throw new UnsafeFilePathError();
    });
    const { service } = makeService(rows);

    await service.deleteMedia('org-a', 'm1');
    expect(rows[0].deletedAt).not.toBeNull();
  });

  it('leaves a thumbnail that another live media still uses', async () => {
    rows.push({
      id: 'm2',
      organizationId: 'org-a',
      path: THUMB,
      thumbnail: null,
      deletedAt: null,
    });
    const { service } = makeService(rows);

    await service.deleteMedia('org-a', 'm1');
    expect(storage.removeFile.mock.calls.map((c) => c[0])).toEqual([FILE]);
  });

  it('leaves a file that another live media still points at', async () => {
    rows.push({
      id: 'm3',
      organizationId: 'org-b',
      path: FILE,
      thumbnail: null,
      deletedAt: null,
    });
    const { service } = makeService(rows);

    await service.deleteMedia('org-a', 'm1');
    expect(storage.removeFile).not.toHaveBeenCalledWith(FILE);
    expect(rows[0].deletedAt).not.toBeNull();
  });

  it('removes nothing for a media without a thumbnail beyond its file', async () => {
    rows[0].thumbnail = null;
    const { service } = makeService(rows);

    await service.deleteMedia('org-a', 'm1');
    expect(storage.removeFile.mock.calls.map((c) => c[0])).toEqual([FILE]);
  });
});

describe('MediaRepository delete queries', () => {
  const model = {
    findFirst: jest.fn().mockResolvedValue(null),
    count: jest.fn().mockResolvedValue(0),
    update: jest.fn().mockResolvedValue({}),
  };
  const repo = new MediaRepository({ model: { media: model } } as any);

  it('scopes the lookup and the soft delete to the organization', async () => {
    await repo.getOwnedMedia('org-a', 'm1');
    expect(model.findFirst.mock.calls[0][0].where).toEqual({
      id: 'm1',
      organizationId: 'org-a',
    });

    await repo.deleteMedia('org-a', 'm1');
    expect(model.update.mock.calls[0][0].where).toEqual({
      id: 'm1',
      organizationId: 'org-a',
    });
    expect(model.update.mock.calls[0][0].data.deletedAt).toBeInstanceOf(Date);
  });

  it('counts only other live rows as references', async () => {
    model.count.mockResolvedValueOnce(1);
    await expect(repo.isFileReferenced(FILE, 'm1')).resolves.toBe(true);
    expect(model.count.mock.calls[0][0].where).toEqual({
      id: { not: 'm1' },
      deletedAt: null,
      OR: [{ path: FILE }, { thumbnail: FILE }],
    });
    await expect(repo.isFileReferenced(FILE, 'm1')).resolves.toBe(false);
  });
});
