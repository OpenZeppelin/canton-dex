import { get } from 'node:http';

const fail = () => process.exit(1);

// Reuse Node's small HTTP client without loading fetch's HTTP stack for every probe.
// Docker supplies the timeout; a success requires a complete response body.
get(process.argv[2], { agent: false }, (response) => {
  response.on('error', fail);
  response.on('end', () => {
    const healthy = response.complete && response.statusCode >= 200 && response.statusCode < 300;
    process.exit(healthy ? 0 : 1);
  });
  response.resume();
}).on('error', fail);
