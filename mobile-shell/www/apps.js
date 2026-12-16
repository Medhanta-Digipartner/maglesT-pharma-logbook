// The two phone apps built from this one shell. Each opens one page of the customer's own Medhanta site: the site's
// base address is asked at first launch (nothing is built in), and the product's host is <product>.<base host>.
window.MEDHANTA_APPS = {
  lead: { id: 'lead', name: 'LEAD Entries', product: 'logbook', path: '/entries', icon: 'lead.png', what: 'Logbook entries on the shop floor: scan, record, sign.' },
  clear: { id: 'clear', name: 'CLEAR Audit', product: 'audit', path: '/field', icon: 'clear.png', what: 'Internal audit points on the phone: answer, verify, approve.' },
};
