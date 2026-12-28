export const ALERTMANAGER_K8S_OOM_SAMPLE = {
  receiver: "sre-pager",
  status: "firing",
  alerts: [
    {
      status: "firing",
      labels: {
        alertname: "KubePodCrashLooping",
        severity: "critical",
        namespace: "payments",
        pod: "billing-worker-7d9f",
        service: "billing-worker",
        container: "billing-worker",
      },
      annotations: {
        summary: "billing-worker is crash looping",
        description: "Pod billing-worker-7d9f CrashLoopBackOff after OOMKilled; heap growth and GC pressure after deploy",
      },
      startsAt: "2026-12-27T18:04:11.000Z",
    },
  ],
  commonLabels: { alertname: "KubePodCrashLooping" },
};

export const NGINX_502_SAMPLE = {
  service: "edge-proxy",
  host: "edge-proxy",
  log: '2026/12/27 18:11:02 [error] 29#29: *4412 upstream timed out (110: Connection timed out) while reading response header from upstream, client: 10.0.4.18, server: edge-proxy, request: "GET /checkout HTTP/1.1", upstream: "http://10.0.8.21:8080/checkout", host: "shop.example"',
  status: 502,
};
