import { useEffect, useState } from "react";
import { Alert, Button, Form, Grid, Input, Modal, Radio, Space, Switch, Table, Tag, Typography } from "antd";
import { PlusOutlined, ReloadOutlined } from "@ant-design/icons";
import { request } from "./api";
import { useAccess, type User } from "./SessionGate";

type Account = User & { active: boolean };
const path = "/api/auth/accounts";

function randomPin() {
  // Discard the partial interval so each six-digit value is equally likely.
  const data = new Uint32Array(1);
  do { crypto.getRandomValues(data); } while (data[0] >= 4294000000);
  return String(data[0] % 1000000).padStart(6, "0");
}

function AccountEditor({ account, onCancel, onSaved }: {
  account: Account | null; onCancel: () => void; onSaved: (account: Account) => void;
}) {
  const { user } = useAccess();
  const self = account?.id === user.id;
  const [name, setName] = useState(account?.name ?? "");
  const [role, setRole] = useState<User["role"]>(account?.role ?? "CASHIER");
  const [active, setActive] = useState(account?.active ?? true);
  const [pin, setPin] = useState("");
  const [confirm, setConfirm] = useState("");
  const [visible, setVisible] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const changed = !account || pin || role !== account.role || active !== account.active;
  const valid = !!name.trim() && changed && (pin.length === 6 || (!!account && !pin));

  async function save() {
    if (!valid || busy) return;
    if (self && confirm !== pin) {
      setError("Hai mã PIN chưa khớp.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const changes = account ? {
        ...(role !== account.role && { role }),
        ...(active !== account.active && { active }),
        ...(pin && { pin }),
      } : { name: name.trim(), role, pin };
      const saved = await request<Account>(account ? path + "/" + account.id : path, {
        method: account ? "PATCH" : "POST", body: JSON.stringify(changes),
      });
      if (self) location.reload();
      else onSaved(saved);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return <Modal open title={account ? "Cập nhật tài khoản" : "Thêm tài khoản"} onCancel={onCancel}
    maskClosable={false} closable={!busy} keyboard={!busy} cancelButtonProps={{ disabled: busy }}
    confirmLoading={busy} okButtonProps={{ disabled: !valid }} onOk={save}
    okText={account ? "Lưu thay đổi" : "Tạo tài khoản"} cancelText="Hủy">
    <Form layout="vertical" onFinish={save} disabled={busy}>
      <Form.Item label="Tên tài khoản" htmlFor="login-name" required>
        <Input id="login-name" autoComplete="off" maxLength={60} value={name} disabled={!!account || busy}
          placeholder="Ví dụ: Lan" onChange={e => setName(e.target.value)} />
      </Form.Item>
      {!self && <Form.Item label="Quyền truy cập" extra={role === "CASHIER"
        ? "Chỉ dùng POS để lên đơn, chuyển bàn, gửi bếp, in và thanh toán."
        : "Toàn quyền trên POS và Web quản lý, gồm cả cấp PIN và phân quyền."}>
        <Radio.Group value={role} onChange={e => setRole(e.target.value)}>
          <Radio value="CASHIER">Thu ngân</Radio>
          <Radio value="MANAGER">Quản lý</Radio>
        </Radio.Group>
      </Form.Item>}
      {account && !self && <Form.Item label="Cho phép đăng nhập" htmlFor="login-active">
        <Switch id="login-active" checked={active} onChange={setActive} />
      </Form.Item>}
      <Form.Item label={account ? "Mã PIN mới" : "Mã PIN"} htmlFor="login-pin" required={!account || self}
        extra={self || (account && !pin) ? undefined : "Ghi lại PIN để giao riêng cho người dùng. Bạn chỉ xem được mã trước khi lưu."}>
        <Space.Compact block>
          <Input.Password id="login-pin" value={pin} autoComplete="new-password" inputMode="numeric" maxLength={6}
            visibilityToggle={{ visible, onVisibleChange: setVisible }}
            placeholder={account && !self ? "Để trống nếu giữ mã cũ" : "6 chữ số"}
            onChange={e => { if (/^[0-9]*$/.test(e.target.value)) setPin(e.target.value); }} />
          <Button onClick={() => { setPin(randomPin()); setVisible(true); }}>Tạo ngẫu nhiên</Button>
        </Space.Compact>
      </Form.Item>
      {self && <Form.Item label="Nhập lại mã PIN mới" htmlFor="confirm-pin" required>
        <Input.Password id="confirm-pin" autoComplete="new-password" inputMode="numeric" maxLength={6}
          value={confirm} onChange={e => { if (/^[0-9]*$/.test(e.target.value)) setConfirm(e.target.value); }} />
      </Form.Item>}
      {account && <Alert type="info" showIcon message={self ? "Đổi PIN sẽ đăng xuất bạn trên mọi thiết bị."
        : "Khi lưu, tài khoản này sẽ đăng xuất trên mọi thiết bị."} />}
      {error && <Alert type="error" showIcon message={error} />}
    </Form>
  </Modal>;
}

export default function AccountsPage() {
  const { user } = useAccess();
  const screens = Grid.useBreakpoint();
  const [rows, setRows] = useState<Account[]>([]);
  const [editing, setEditing] = useState<Account | null>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  async function load() {
    setLoading(true);
    setError("");
    try { setRows(await request<Account[]>(path)); }
    catch (err) { setError((err as Error).message); }
    finally { setLoading(false); }
  }
  useEffect(() => { void load(); }, []);

  return <>
    <div className="toolbar">
      <Typography.Title level={4} style={{ margin: 0, flex: "1 1 auto" }}>Tài khoản và phân quyền</Typography.Title>
      <Button icon={<ReloadOutlined aria-hidden />} onClick={load} loading={loading}>Làm mới</Button>
      <Button type="primary" icon={<PlusOutlined aria-hidden />} onClick={() => setEditing(null)}>Thêm tài khoản</Button>
    </div>
    <Typography.Paragraph>
      <strong>Thu ngân</strong> chỉ bán hàng trên POS.
      {" "}<strong>Quản lý</strong> có toàn quyền trên POS và Web quản lý.
    </Typography.Paragraph>
    {error && <Alert type="error" message={error} showIcon />}
    <Table<Account> rowKey="id" dataSource={rows} loading={loading} pagination={false}
      size="small" columns={[
        { title: "Tên tài khoản", dataIndex: "name", render: (name, row) =>
          <div style={{ overflowWrap: "anywhere" }}>
            {name}{row.id === user.id ? " (bạn)" : ""}
            {!screens.sm && <div><Typography.Text type="secondary">
              {row.role === "MANAGER" ? "Quản lý" : "Thu ngân"} · {row.active ? "Đang dùng" : "Đã khóa"}
            </Typography.Text></div>}
          </div> },
        { title: "Quyền", responsive: ["sm"], width: 112, render: (_, row) => row.role === "MANAGER" ? "Quản lý" : "Thu ngân" },
        { title: "Trạng thái", responsive: ["sm"], width: 115, render: (_, row) => row.active
          ? <Tag color="green">Đang dùng</Tag> : <Tag>Đã khóa</Tag> },
        { title: "Thao tác", width: 115, render: (_, row) =>
          <Button onClick={() => setEditing(row)}>{row.id === user.id ? "Đổi PIN" : "Chỉnh sửa"}</Button> }
      ]} />
    {editing !== undefined && <AccountEditor account={editing} onCancel={() => setEditing(undefined)}
      onSaved={() => { setEditing(undefined); void load(); }} />}
  </>;
}
