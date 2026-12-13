// Loaded only into the isolated Next.js verifier process.
if (process.env.MMS_UPLOAD_TEST_DIR) {
  setInterval(() => {
    const { rss, heapUsed, external } = process.memoryUsage();
    console.log("UPLOAD_MEMORY", rss, heapUsed, external);
  }, 50).unref();
}
