// Host-level suppression only. This never alters records in a person's PDS.
// Add a DID only after the operator has reviewed a takedown request.
export const suppressedDids = new Set([]);

// A contributor hidden from one project page, after they asked ItFtI to stop
// showing them there. Keyed by the project's at:// URI; the project's own
// record still names them.
export const hiddenContributors = new Map([]);

export const contributorHidden = (projectUri, did) => hiddenContributors.get(projectUri)?.has(did) === true;
