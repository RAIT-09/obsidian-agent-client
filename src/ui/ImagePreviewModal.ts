/**
 * Modal for viewing chat images at full size.
 *
 * Shows one image fitted to the window. When opened with several images
 * (e.g. all images of one message), the left/right arrow keys and the
 * on-screen buttons step through them. Closes on Esc, the close button,
 * or a click on the backdrop.
 */

import type { KeyboardEvent } from "react";
import { Modal, App, setIcon } from "obsidian";

export interface PreviewImage {
	mimeType: string;
	data: string;
}

/**
 * Props that make a thumbnail `<img>` behave like a button: focusable with
 * Tab and activated with click, Enter or Space.
 */
export function zoomableImageProps(
	app: App,
	images: PreviewImage[],
	index: number,
) {
	const onOpen = () => new ImagePreviewModal(app, images, index).open();
	return {
		role: "button" as const,
		tabIndex: 0,
		"aria-label": `Open image ${index + 1} of ${images.length}`,
		onClick: onOpen,
		onKeyDown: (evt: KeyboardEvent) => {
			if (evt.key === "Enter" || evt.key === " ") {
				evt.preventDefault();
				onOpen();
			}
		},
	};
}

export class ImagePreviewModal extends Modal {
	private images: PreviewImage[];
	private index: number;
	private imgEl: HTMLImageElement | null = null;
	private counterEl: HTMLElement | null = null;

	constructor(app: App, images: PreviewImage[], startIndex = 0) {
		super(app);
		this.images = images;
		this.index = Math.min(Math.max(startIndex, 0), images.length - 1);
	}

	onOpen() {
		const { contentEl, modalEl } = this;
		modalEl.addClass("agent-client-image-preview-modal");
		contentEl.empty();

		const stage = contentEl.createDiv({
			cls: "agent-client-image-preview-stage",
		});
		// A press that starts on a navigation button can end over the padding.
		stage.addEventListener("mousedown", (evt) => {
			if (evt.button === 0 && evt.target === stage) this.close();
		});

		this.imgEl = stage.createEl("img", {
			cls: "agent-client-image-preview-img",
		});

		if (this.images.length > 1) {
			const prevButton = stage.createEl("button", {
				cls: "agent-client-image-preview-nav agent-client-image-preview-prev",
				attr: { "aria-label": "Previous image" },
			});
			setIcon(prevButton, "chevron-left");
			prevButton.addEventListener("click", () => this.step(-1));

			const nextButton = stage.createEl("button", {
				cls: "agent-client-image-preview-nav agent-client-image-preview-next",
				attr: { "aria-label": "Next image" },
			});
			setIcon(nextButton, "chevron-right");
			nextButton.addEventListener("click", () => this.step(1));

			this.counterEl = contentEl.createDiv({
				cls: "agent-client-image-preview-counter",
				attr: { role: "status" },
			});

			this.scope.register(null, "ArrowLeft", () => {
				this.step(-1);
				return false;
			});
			this.scope.register(null, "ArrowRight", () => {
				this.step(1);
				return false;
			});
		}

		this.render();
	}

	onClose() {
		this.contentEl.empty();
		this.imgEl = null;
		this.counterEl = null;
	}

	private step(delta: number) {
		const count = this.images.length;
		this.index = (this.index + delta + count) % count;
		this.render();
	}

	private render() {
		const image = this.images[this.index];
		if (!image || !this.imgEl) return;
		this.imgEl.src = `data:${image.mimeType};base64,${image.data}`;
		this.imgEl.alt = `Image ${this.index + 1} of ${this.images.length}`;
		this.counterEl?.setText(`${this.index + 1} / ${this.images.length}`);
	}
}
