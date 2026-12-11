// Fold journal decisions into an identity table, then derive totals from final membership.
// This deliberately does not import the product reducer, revision logic, or timestamp helpers.
export function reference({config, journal}) {
  const scans = new Map();
  const createdWindows = new Set();
  const statuses = [];
  let watermark = -Infinity;
  let highest = -Infinity;

  for (const item of journal) {
    const {command} = item;
    let status;
    if (command.type === 'watermark') {
      watermark = Date.parse(command.at);
      status = 'watermark moved';
    } else if (command.type === 'correction') {
      const scan = scans.get(`${command.gate}/${command.id}`);
      status = command.action === 'void' ? 'voided' : scan.state === 'held' ? 'held scan counted' : 'reinstated';
      scan.state = command.action === 'void' ? 'voided' : 'counted';
      createdWindows.add(scan.start);
    } else {
      const scan = command.scan;
      const identity = `${scan.gate}/${scan.id}`;
      const time = Date.parse(scan.eventAt);
      const start = time - (time % config.windowMs);
      const end = start + config.windowMs;
      const previouslySeen = scans.get(identity);
      if (previouslySeen) {
        status = Object.keys(scan).every((field) => scan[field] === previouslySeen.scan[field]) ? 'duplicate' : 'conflict';
      } else if (time - Date.parse(item.processingAt) > config.futureSkewMs) {
        status = 'future';
      } else {
        const closed = end <= watermark;
        const hold = closed && (config.latePolicy === 'hold' || watermark - end >= config.graceMs);
        if (hold) {
          status = 'held';
        } else {
          status = closed ? 'late revision' : time < highest ? 'out of order' : 'counted';
          highest = Math.max(highest, time);
          const allowedProgress = Math.min(Date.parse(item.processingAt), highest - config.lagMs);
          watermark = Math.max(watermark, allowedProgress);
          createdWindows.add(start);
        }
        scans.set(identity, {scan, start, state: hold ? 'held' : 'counted'});
      }
    }
    statuses.push(status);
  }

  const windows = [...createdWindows].sort((a, b) => b - a).map((start) => {
    const counted = [...scans.values()].filter((scan) => scan.start === start && scan.state === 'counted');
    const entries = counted.filter(({scan}) => scan.direction === 'entry').length;
    const exits = counted.length - entries;
    const end = start + config.windowMs;
    const phase = watermark < end ? 'open' : watermark >= end + config.graceMs ? 'sealed' : 'closed';
    return {start: new Date(start).toISOString(), entries, exits, net: entries - exits, phase};
  });
  return {windows, statuses, watermark: Number.isFinite(watermark) ? new Date(watermark).toISOString() : null};
}
