import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Room } from 'livekit-client';
const sdk = vi.hoisted(() => ({
  initialize: vi.fn(),
  load: vi.fn(),
  view: vi.fn(),
  attach: vi.fn(),
  detach: vi.fn(),
  dispose: vi.fn(),
  autoRender: true,
  currentView: undefined as { onFirstRendering?: () => void } | undefined,
}));
vi.mock('@spatius/avatarkit', () => ({
  AvatarSDK: { configuration: {}, initialize: sdk.initialize },
  AvatarManager: { shared: { load: sdk.load } },
  DrivingServiceMode: { rtc: 'rtc' },
  AvatarView: class {
    onFirstRendering?: () => void;
    constructor() {
      sdk.currentView = this;
      queueMicrotask(() => {
        if (sdk.autoRender) this.onFirstRendering?.();
      });
      sdk.view();
    }
    dispose = sdk.dispose;
  },
}));
vi.mock('@spatius/avatarkit-rtc', () => ({
  LiveKitProvider: class {},
  AvatarPlayer: class {
    attach = sdk.attach;
    detach = sdk.detach;
  },
}));
import { attachAvatarSession } from '../../web/avatar-session.js';
const credentials = {
  server_url: 'wss://example.invalid',
  participant_token: 'token',
  room_name: 'room',
  spatius_app_id: 'app',
  spatius_avatar_id: 'configured-avatar',
};
beforeEach(() => {
  sdk.autoRender = true;
  sdk.currentView = undefined;
  sdk.load.mockResolvedValue({});
  sdk.attach.mockResolvedValue(undefined);
  sdk.detach.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});
describe('AvatarKit external room adapter', () => {
  it('applies the public background behind the view and removes it on disposal', async () => {
    const container = { style: { backgroundImage: '' } } as HTMLElement;
    const controller = await attachAvatarSession(
      container,
      {
        ...credentials,
        spatius_avatar_background_url: 'https://cdn.example.com/room.jpg',
      },
      {} as Room,
      new AbortController().signal,
      vi.fn(),
    );
    expect(container.style.backgroundImage).toBe(
      'url("https://cdn.example.com/room.jpg")',
    );
    await controller.dispose();
    expect(container.style.backgroundImage).toBe('');
  });

  it('attaches to the host room and only detaches/disposes its own resources', async () => {
    const room = { connect: vi.fn(), disconnect: vi.fn() } as unknown as Room;
    const controller = await attachAvatarSession(
      { style: { backgroundImage: '' } } as HTMLElement,
      credentials,
      room,
      new AbortController().signal,
      vi.fn(),
    );
    expect(sdk.load).toHaveBeenCalledWith('configured-avatar');
    expect(sdk.attach).toHaveBeenCalledExactlyOnceWith(room);
    expect(room.connect).not.toHaveBeenCalled();
    await controller.dispose();
    await controller.dispose();
    expect(sdk.detach).toHaveBeenCalledOnce();
    expect(sdk.dispose).toHaveBeenCalledOnce();
    expect(room.disconnect).not.toHaveBeenCalled();
  });
  it('cleans up an attach failure and still disposes the view when detach fails', async () => {
    sdk.attach.mockRejectedValueOnce(new Error('attach failed'));
    sdk.detach.mockRejectedValueOnce(new Error('already detached'));
    await expect(
      attachAvatarSession(
        { style: { backgroundImage: '' } } as HTMLElement,
        credentials,
        {} as Room,
        new AbortController().signal,
        vi.fn(),
      ),
    ).rejects.toThrow('attach failed');
    expect(sdk.dispose).toHaveBeenCalledOnce();
  });
  it('does not construct a late renderer after an aborted asset load', async () => {
    let finish!: (value: object) => void;
    sdk.load.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const controller = new AbortController();
    const pending = attachAvatarSession(
      { style: { backgroundImage: '' } } as HTMLElement,
      credentials,
      {} as Room,
      controller.signal,
      vi.fn(),
    );
    const rejected = expect(pending).rejects.toMatchObject({
      name: 'AbortError',
    });
    controller.abort();
    finish({});
    await rejected;
    expect(sdk.view).not.toHaveBeenCalled();
    expect(sdk.attach).not.toHaveBeenCalled();
  });
});

describe('first rendering lifecycle', () => {
  const start = (signal = new AbortController().signal) =>
    attachAvatarSession(
      { style: { backgroundImage: '' } } as HTMLElement,
      credentials,
      {} as Room,
      signal,
      vi.fn(),
    );
  it('waits for the first frame before attaching', async () => {
    sdk.autoRender = false;
    const pending = start();
    await vi.waitFor(() => expect(sdk.currentView).toBeDefined());
    expect(sdk.attach).not.toHaveBeenCalled();
    sdk.currentView!.onFirstRendering!();
    const controller = await pending;
    expect(sdk.attach).toHaveBeenCalledOnce();
    expect(sdk.currentView!.onFirstRendering).toBeUndefined();
    await controller.dispose();
  });
  it('cancels while waiting and ignores a late first frame', async () => {
    sdk.autoRender = false;
    const abort = new AbortController();
    const pending = start(abort.signal);
    const rejected = expect(pending).rejects.toMatchObject({
      name: 'AbortError',
    });
    await vi.waitFor(() => expect(sdk.currentView).toBeDefined());
    const late = sdk.currentView!.onFirstRendering!;
    abort.abort();
    await rejected;
    late();
    expect(sdk.attach).not.toHaveBeenCalled();
    expect(sdk.dispose).toHaveBeenCalledOnce();
    expect(sdk.currentView!.onFirstRendering).toBeUndefined();
  });
  it('clears the timer on success and can start again after cancellation', async () => {
    vi.useFakeTimers();
    sdk.autoRender = false;
    const abort = new AbortController();
    const pending = start(abort.signal);
    const rejected = expect(pending).rejects.toMatchObject({
      name: 'AbortError',
    });
    await vi.advanceTimersByTimeAsync(0);
    const late = sdk.currentView!.onFirstRendering!;
    abort.abort();
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
    sdk.autoRender = true;
    const next = start();
    await vi.advanceTimersByTimeAsync(0);
    const controller = await next;
    late();
    expect(sdk.attach).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(sdk.load).toHaveBeenCalledTimes(2);
    await controller.dispose();
    expect(sdk.dispose).toHaveBeenCalledTimes(2);
  });
  it('cleans up when initialization never produces a frame', async () => {
    vi.useFakeTimers();
    sdk.autoRender = false;
    const pending = start();
    const rejected = expect(pending).rejects.toThrow(
      'Avatar rendering did not become ready',
    );
    await vi.advanceTimersByTimeAsync(30_000);
    await rejected;
    expect(sdk.attach).not.toHaveBeenCalled();
    expect(sdk.dispose).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('does not attach if aborted immediately after the first frame', async () => {
    sdk.autoRender = false;
    const abort = new AbortController();
    const pending = start(abort.signal);
    const rejected = expect(pending).rejects.toMatchObject({
      name: 'AbortError',
    });
    await vi.waitFor(() => expect(sdk.currentView).toBeDefined());
    sdk.currentView!.onFirstRendering!();
    abort.abort();
    await rejected;
    expect(sdk.attach).not.toHaveBeenCalled();
    expect(sdk.dispose).toHaveBeenCalledOnce();
  });
});
