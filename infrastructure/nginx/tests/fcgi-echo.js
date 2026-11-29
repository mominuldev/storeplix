// TEST ONLY (CI `observability-config`): a FastCGI responder that answers every request with the parameters nginx sent,
// as JSON. It stands in for php-fpm, so the nginx config can be checked for what PHP would really receive
// (REMOTE_ADDR, HTTP_X_FORWARDED_FOR). Never part of a deployment.
const net = require('net');

const record = (type, id, body) => {
  const head = Buffer.alloc(8);
  head[0] = 1;
  head[1] = type;
  head.writeUInt16BE(id, 2);
  head.writeUInt16BE(body.length, 4);
  return Buffer.concat([head, body]);
};

const parse = (buf) => {
  const out = {};
  let at = 0;
  const length = () => {
    if (buf[at] < 128) return buf[at++];
    const n = buf.readUInt32BE(at) & 0x7fffffff;
    at += 4;
    return n;
  };
  while (at < buf.length) {
    const name = length();
    const value = length();
    out[buf.toString('utf8', at, at + name)] = buf.toString('utf8', at + name, at + name + value);
    at += name + value;
  }
  return out;
};

net.createServer((socket) => {
  let data = Buffer.alloc(0);
  let params = Buffer.alloc(0);
  socket.on('error', () => socket.destroy());
  socket.on('data', (chunk) => {
    data = Buffer.concat([data, chunk]);
    while (data.length >= 8) {
      const size = 8 + data.readUInt16BE(4) + data[6];
      if (data.length < size) return;
      const type = data[1];
      const id = data.readUInt16BE(2);
      const body = data.subarray(8, 8 + data.readUInt16BE(4));
      data = data.subarray(size);
      if (type === 4) params = Buffer.concat([params, body]); // FCGI_PARAMS
      if (type === 5 && body.length === 0) { // end of FCGI_STDIN: answer
        const text = `Content-Type: application/json\r\n\r\n${JSON.stringify(parse(params))}\n`;
        socket.write(record(6, id, Buffer.from(text)));
        socket.write(record(6, id, Buffer.alloc(0)));
        socket.end(record(3, id, Buffer.alloc(8)));
      }
    }
  });
}).listen(9000, '0.0.0.0');
