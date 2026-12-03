export { AppError, ROLE_RANK, forbidden, notFound, slugify, randomToken } from '@moooni/shared';
import { randomToken } from '@moooni/shared';
export const hashLike = () => randomToken(6).toLowerCase();
