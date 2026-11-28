// A state-changing request must come from one of our own pages: same Origin, or
// (when a browser sends Origin: null or none) same-origin fetch metadata.
export function isSameOrigin(req, publicBaseUrl) {
  const origin = req.get('origin');
  // Origin: null is what some browsers send from privacy-restricted pages: treat it as absent.
  if (origin !== undefined && origin !== 'null') return origin === publicBaseUrl;
  return req.get('sec-fetch-site') === 'same-origin';
}
