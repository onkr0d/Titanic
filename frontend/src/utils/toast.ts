import { Slide, toast, ToastOptions } from 'react-toastify';

const getCurrentTheme = (): 'light' | 'dark' => {
    return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
};

const getDefaultOptions = (): ToastOptions => ({
    position: "top-right",
    autoClose: 5000,
    hideProgressBar: false,
    closeOnClick: true,
    pauseOnFocusLoss: false,
    pauseOnHover: false,
    draggable: true,
    progress: undefined,
    transition: Slide,
    theme: getCurrentTheme(),
});

export const showToast = {
    success: (message: string, options?: ToastOptions) => {
        toast.success(message, { ...getDefaultOptions(), ...options });
    },
    error: (message: string, options?: ToastOptions) => {
        toast.error(message, { ...getDefaultOptions(), ...options });
    },
    info: (message: string, options?: ToastOptions) => {
        toast.info(message, { ...getDefaultOptions(), ...options });
    },
    warning: (message: string, options?: ToastOptions) => {
        toast.warning(message, { ...getDefaultOptions(), ...options });
    },
}; 