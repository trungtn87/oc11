import { Component, Suspense, type ReactNode } from "react";

export default class ModuleBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (this.state.failed) {
      return <div role="alert">Không mở được giao diện. <button onClick={() => location.reload()}>Tải lại trang</button></div>;
    }
    return <Suspense fallback={<p role="status">Đang mở giao diện…</p>}>{this.props.children}</Suspense>;
  }
}
