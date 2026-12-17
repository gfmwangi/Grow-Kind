"use strict";

(function exposeSessionApi(root, createApi) {
  const sessionApi = createApi();
  if (typeof module === "object" && module.exports) {
    module.exports = sessionApi;
  } else {
    root.GrowKindSessionApi = sessionApi;
  }
})(globalThis, function createSessionApi() {
  async function postCompletedSession(date, fetchImpl = globalThis.fetch) {
    const response = await fetchImpl("/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date })
    });
    if (!response.ok) throw new Error("Could not save the completed session.");
    return response.json();
  }

  return { postCompletedSession };
});
