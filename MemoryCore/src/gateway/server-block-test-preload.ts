/** For tests of a real process: SIGUSR2 blocks its event loop for `CORE_TEST_BLOCK_MS`. */

process.on("SIGUSR2", () => {
  const until = Date.now() + Number(process.env.CORE_TEST_BLOCK_MS ?? 2000);
  while (Date.now() < until);
});
