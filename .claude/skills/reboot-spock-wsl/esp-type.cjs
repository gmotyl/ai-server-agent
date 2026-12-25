// usage: node esp-type.cjs "<command to type in Win+R>"
const fs = require('fs'), path = require('path'), dgram = require('dgram');
const HOME = path.resolve(__dirname, '../../..');
const sw = require(path.join(HOME, 'panel/spock-wake.cjs'));
const conf = {};
for (const l of fs.readFileSync(path.join(HOME, 'config/agent.conf'), 'utf8').split('\n')) {
  const m = l.match(/^([A-Z_0-9]+)=(.*)$/); if (m) conf[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
}
const steps = [{ gui: 0x15 }, { pause: 1000 }, { text: '$PIN' }, { pause: 300 }, { key: 0x28 }]; // Win+R, type, Enter
const waker = sw.createWaker({
  config: { FRAME_KEY: conf.FRAME_KEY, ESP_IP: conf.ESP_IP, ESP_PORT: conf.ESP_PORT,
    SPOCK_STEPS_JSON: JSON.stringify(steps),
    SPOCK_COUNTER_FILE: conf.SPOCK_COUNTER_FILE || path.join(HOME, 'data', 'spock-wake-counter') },
  dgram, fs, log: (m) => console.log(m),
});
waker.wake({ pin: process.argv[2] }).then((r) => console.log(JSON.stringify(r)));
