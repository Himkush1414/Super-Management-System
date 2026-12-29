const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** An id from a web address: anything else can't exist, and the database would answer with an error. */
export const isUuid = (v: string) => UUID.test(v);
