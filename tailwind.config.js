module.exports = {
  darkMode: 'class',
  content: ['./index.html', './src/**/*.{js,jsx,ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // Compatibility-safe semantic palette used by DesktopApp.jsx
        slate: '#243447',
        mist: '#e8f2fb',
        amber: '#ffd27a',
        lime: '#c9f0a5'
      },
      fontFamily: {
        display: ['Segoe UI', 'Tahoma', 'Verdana', 'sans-serif']
      }
    },
  },
  plugins: [],
};