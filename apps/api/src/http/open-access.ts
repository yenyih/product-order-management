import { SetMetadata } from '@nestjs/common';

/** Who may call a route that needs neither a session nor the website's key. */
export type OpenAccess = 'signed webhook' | 'public link' | 'anyone';
export const OPEN_ACCESS = 'http:open-access';

/** Says it for the API docs, which have no route without it. The route itself does the checking. */
export const OpenTo = (who: OpenAccess) => SetMetadata(OPEN_ACCESS, who);
