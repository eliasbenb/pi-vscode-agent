import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readSdkAuth, SDK_AUTH_INSTALLED, usesManagedCredentials } from "#/host/bootstrap";
import { runtimeCredentials } from "#/host/credentials/broker";

interface AuthOptions {
  signal?: AbortSignal;
}

interface CredentialStore {
  read(provider: string, options?: AuthOptions): Promise<unknown>;
  list(options?: AuthOptions): Promise<unknown>;
  modify(provider: string, fn: (current: unknown) => Promise<unknown>, options?: AuthOptions): Promise<unknown>;
  delete(provider: string, options?: AuthOptions): Promise<void>;
}

interface AuthStorage {
  fromStorage(backend: {
    withLock(): never;
    withLockAsync<T>(
      fn: (current: string | undefined) => Promise<{ result: T; next?: string }>,
      options?: AuthOptions,
    ): Promise<T>;
  }): CredentialStore;
  inMemory(data: object): CredentialStore;
}

interface ModelRuntime {
  create(options?: { authPath?: string; credentials?: CredentialStore }): Promise<unknown>;
}

const absolute = (path: string) => (process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path));

export function installManagedCredentials(runtime: ModelRuntime, storage: AuthStorage, getAgentDir: () => string) {
  const auth = readSdkAuth();
  if (!auth) throw new Error("Missing Pi credential bootstrap. Run Pi: Restart Host.");
  const source = runtimeCredentials(auth.directory, auth.instance);
  const locked = storage.fromStorage({
    withLock() {
      throw new Error("Pi's credentials are only available asynchronously");
    },
    async withLockAsync(fn, options) {
      const held = await source.lock(options?.signal);
      let settled = false;
      try {
        options?.signal?.throwIfAborted();
        const { result, next } = await fn(held.text);
        options?.signal?.throwIfAborted();
        settled = true;
        await held.commit(next);
        return result;
      } finally {
        if (!settled) await held.commit().catch(() => {});
      }
    },
  });
  const snapshot = async (options?: AuthOptions) => {
    const contents = await source.read(options?.signal);
    return storage.inMemory(contents ? JSON.parse(contents) : {});
  };
  const credentials: CredentialStore = {
    read: async (provider, options) => (await snapshot(options)).read(provider, options),
    list: async (options) => (await snapshot(options)).list(options),
    modify: (provider, fn, options) => locked.modify(provider, fn, options),
    delete: (provider, options) => locked.delete(provider, options),
  };
  const create = runtime.create.bind(runtime);
  const managedPath = absolute(resolve(auth.profile, "auth.json"));
  runtime.create = (options = {}) => {
    const authPath = options.authPath ?? resolve(getAgentDir(), "auth.json");
    return create(options.credentials || absolute(authPath) !== managedPath ? options : { ...options, credentials });
  };
  Reflect.set(globalThis, SDK_AUTH_INSTALLED, true);
}

if (typeof registerHooks === "function" && usesManagedCredentials()) {
  const bootstrap = JSON.stringify(pathToFileURL(__filename).href);
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (!url.endsWith("/core/model-runtime.js") || url !== readSdkAuth()?.module) return result;
      if (result.format !== "module" || result.source == null) throw new Error("Couldn't load Pi's credential runtime");
      const source = typeof result.source === "string" ? result.source : new TextDecoder().decode(result.source);
      return {
        ...result,
        source: `${source}\nimport __piManaged from ${bootstrap};
import { AuthStorage as __piAuthStorage } from "./auth-storage.js";
import { getAgentDir as __piAgentDir } from "../config.js";
__piManaged.installManagedCredentials(ModelRuntime, __piAuthStorage, __piAgentDir);\n`,
      };
    },
  });
}
