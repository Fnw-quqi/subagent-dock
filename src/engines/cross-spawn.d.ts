declare module 'cross-spawn' {
  import type {
    ChildProcess,
    SpawnOptions,
    SpawnSyncOptions,
    SpawnSyncOptionsWithBufferEncoding,
    SpawnSyncOptionsWithStringEncoding,
    SpawnSyncReturns,
  } from 'node:child_process';

  function crossSpawn(
    command: string,
    args?: readonly string[],
    options?: SpawnOptions,
  ): ChildProcess;

  namespace crossSpawn {
    const spawn: typeof crossSpawn;
    function sync(
      command: string,
      args?: readonly string[],
      options?: SpawnSyncOptionsWithStringEncoding,
    ): SpawnSyncReturns<string>;
    function sync(
      command: string,
      args?: readonly string[],
      options?: SpawnSyncOptionsWithBufferEncoding,
    ): SpawnSyncReturns<Buffer>;
    function sync(
      command: string,
      args?: readonly string[],
      options?: SpawnSyncOptions,
    ): SpawnSyncReturns<string | Buffer>;
  }

  export = crossSpawn;
}
