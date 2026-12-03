import { defineRailway, github, project, service, volume } from "railway/iac";
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
export const partial = "itfti-server";
export default defineRailway(() => {
  const itftiServer = service("itfti-server", {
    source: github("zhiganov/itfti-server", { branch: "main", checkSuites: false }),
    build: { buildEnvironment: "V3", builder: "RAILPACK" },
    start: "node src/index.js",
    healthcheck: "/health",
    volumeMounts: {
      "/data": volume("itfti-server-volume", {
        region: "europe-west4-drams3a",
        sizeMB: 1024,
      }),
    },
    healthcheckTimeout: 60,
    replicas: { "europe-west4-drams3a": 1 },
    domains: ["mcp.itfti.org"],
  });

  return project("ItFtI.org", {
    variables: { managed: false },
    resources: [itftiServer],
  });
});
