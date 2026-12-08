import { handleRcellRequest } from '@/lib/integrations/rcell/handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, { params }: { params: Promise<{ operation: string }> }) {
  return handleRcellRequest(request, (await params).operation);
}
