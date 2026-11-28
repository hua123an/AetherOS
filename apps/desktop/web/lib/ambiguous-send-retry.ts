import type { ImageContent } from "../types";

export interface AmbiguousSendRetry {
	submissionId: string;
	prompt: string;
	images: ImageContent[];
	expiresAt: number;
}

export function reusableSubmissionId(
	candidate: AmbiguousSendRetry | undefined,
	prompt: string,
	images: ImageContent[],
	now = Date.now(),
): string | undefined {
	if (!candidate || candidate.expiresAt <= now || candidate.prompt !== prompt) return undefined;
	if (candidate.images.length !== images.length) return undefined;
	return candidate.images.every((image, index) =>
		image.mimeType === images[index]?.mimeType && image.data === images[index]?.data,
	) ? candidate.submissionId : undefined;
}
