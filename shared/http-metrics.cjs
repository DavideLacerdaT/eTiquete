const { performance } = require('node:perf_hooks');

function instrumentHttp(handler) {
  const requests = new Map();
  const bounds = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

  return (request, response) => {
    const path = request.url.split('?', 1)[0];

    if (request.method === 'GET' && path === '/metrics') {
      const lines = [
        '# HELP etiquete_http_requests_total Completed HTTP responses.',
        '# TYPE etiquete_http_requests_total counter',
      ];

      for (const [status, series] of requests) {
        lines.push(`etiquete_http_requests_total{status="${status}"} ${series.count}`);
      }

      lines.push(
        '# HELP etiquete_http_request_duration_seconds HTTP response duration in seconds.',
        '# TYPE etiquete_http_request_duration_seconds histogram',
      );

      for (const [status, series] of requests) {
        bounds.forEach((bound, index) => {
          lines.push(
            `etiquete_http_request_duration_seconds_bucket{status="${status}",le="${bound}"} ${series.buckets[index]}`,
          );
        });
        lines.push(
          `etiquete_http_request_duration_seconds_bucket{status="${status}",le="+Inf"} ${series.count}`,
          `etiquete_http_request_duration_seconds_sum{status="${status}"} ${series.sum}`,
          `etiquete_http_request_duration_seconds_count{status="${status}"} ${series.count}`,
        );
      }

      response.writeHead(200, {
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(lines.join('\n') + '\n');
      return;
    }

    if (path !== '/health') {
      const start = performance.now();

      response.once('finish', () => {
        const duration = (performance.now() - start) / 1000;
        const status = response.statusCode;

        if (!requests.has(status)) {
          requests.set(status, { count: 0, sum: 0, buckets: bounds.map(() => 0) });
        }

        const series = requests.get(status);
        series.count += 1;
        series.sum += duration;

        bounds.forEach((bound, index) => {
          if (duration <= bound) {
            series.buckets[index] += 1;
          }
        });
      });
    }

    return handler(request, response);
  };
}

module.exports = { instrumentHttp };
