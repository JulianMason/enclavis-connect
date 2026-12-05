import { afterEach } from "vitest";

/**
 * Gives the test worker one turn of its event loop after each test.
 *
 * Vitest moves from one test to the next on promises alone. A file whose tests
 * do only synchronous work, such as the owner database and the Windows
 * PowerShell calls, never lets the worker read a reply from the main process.
 * Vitest 3 gives each such call sixty seconds, so a slow Windows runner failed
 * a passing file once the whole file ran past a minute. With this turn the
 * replies are read after every test, and one test is bounded by its own timeout.
 */
afterEach(() => new Promise<void>((resolve) => { setImmediate(resolve); }));
