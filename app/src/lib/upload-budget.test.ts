import { expect, it } from 'vitest';
import { withUploadSlot } from '../pages/api/ipfs-upload';

it('bounds concurrent uploads and releases capacity on success and failure', async () => {
  let done!: () => void;
  const wait = new Promise<void>(resolve => { done = resolve; });
  const pending = withUploadSlot(async () => { await wait; return new Response(); });
  const failed = withUploadSlot(async () => { await wait; throw new Error('test failure'); });
  expect((await withUploadSlot(async () => new Response())).status).toBe(429);
  done();
  await expect(failed).rejects.toThrow('test failure');
  expect((await pending).status).toBe(200);
  expect((await withUploadSlot(async () => new Response())).status).toBe(200);
});
