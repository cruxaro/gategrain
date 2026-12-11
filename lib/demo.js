const scan = (processing, event, gate, id, ticket, direction = 'entry') => ({
  processingAt: `2026-06-20T${processing}:00.000Z`,
  command: {type: 'scan', scan: {id, gate, ticket, direction, eventAt: `2026-06-20T${event}:00.000Z`}},
});

export const DEMO = [
  scan('20:01', '20:01', 'north', 'N-101', 'T-401'),
  scan('20:04', '20:04', 'north', 'N-102', 'T-402'),
  scan('20:04', '20:03', 'balcony', 'B-201', 'T-403'),
  scan('20:08', '20:08', 'north', 'N-103', 'T-404'),
  scan('20:09', '20:02', 'east', 'E-301', 'T-405'),
  scan('20:09', '20:04', 'east', 'E-302', 'T-401', 'exit'),
  scan('20:10', '20:02', 'east', 'E-301', 'T-405'),
  scan('20:10', '20:02', 'east', 'E-301', 'T-999'),
  scan('20:13', '20:12', 'balcony', 'B-202', 'T-406'),
  scan('20:14', '20:11', 'north', 'N-104', 'T-402', 'exit'),
  {
    processingAt: '2026-06-20T20:17:00.000Z',
    command: {type: 'watermark', at: '2026-06-20T20:17:00.000Z', reason: 'Floor lead closed the offline upload interval.'},
  },
  scan('20:18', '20:03', 'east', 'E-303', 'T-407'),
  {
    processingAt: '2026-06-20T20:19:00.000Z',
    command: {type: 'correction', gate: 'east', id: 'E-303', action: 'count', expectedReceipt: 12, reason: 'Supervisor matched the scan to the signed gate sheet.'},
  },
  {
    processingAt: '2026-06-20T20:20:00.000Z',
    command: {type: 'correction', gate: 'north', id: 'N-102', action: 'void', expectedReceipt: 2, reason: 'Scanner training pass was included in the live batch.'},
  },
];
