"use client";

import { Toaster as Sonner, type ToasterProps } from "sonner";

const Toaster = ({ ...props }: ToasterProps) => {
	return (
		<Sonner
			theme="system"
			className="toaster bosun-toaster"
			closeButton
			toastOptions={{
				classNames: {
					toast: "bosun-toast",
					title: "bosun-toast-title",
					description: "bosun-toast-description",
					actionButton: "bosun-toast-action",
					cancelButton: "bosun-toast-cancel",
					closeButton: "bosun-toast-close",
					success: "bosun-toast-success",
					error: "bosun-toast-error",
					warning: "bosun-toast-warning",
					info: "bosun-toast-info",
					loading: "bosun-toast-loading",
				},
			}}
			{...props}
		/>
	);
};

export { Toaster };
