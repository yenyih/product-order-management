/** Whether `id` can be one of the API's. Anything else in an address is a page that isn't there. */
export const isId = (id: string): boolean => /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id);
