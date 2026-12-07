import React, { useEffect, useLayoutEffect, useRef, useState } from "react";

const MemoryContextMenu = ({ x, y, memory, onClose, onEdit, onSelectMedia, onDelete }) => {
  const menuRef = useRef(null);
  const [position, setPosition] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const updatePosition = () => {
      const menu = menuRef.current;
      if (!menu) return;
      const margin = 8;
      setPosition({
        left: Math.max(margin, Math.min(x, window.innerWidth - menu.offsetWidth - margin)),
        top: Math.max(margin, Math.min(y, window.innerHeight - menu.offsetHeight - margin)),
      });
    };
    updatePosition();
    menuRef.current?.querySelector("button")?.focus({ preventScroll: true });
    window.addEventListener("resize", updatePosition);
    return () => window.removeEventListener("resize", updatePosition);
  }, [x, y]);

  useEffect(() => {
    const closeOnOutsideClick = (event) => {
      if (!menuRef.current?.contains(event.target)) onClose();
    };
    const closeOnEscape = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener("mousedown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    window.addEventListener("scroll", onClose, true);
    return () => {
      document.removeEventListener("mousedown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
      window.removeEventListener("scroll", onClose, true);
    };
  }, [onClose]);

  return (
    <div
      ref={menuRef}
      className="memory-context-menu"
      role="menu"
      aria-label={`Actions for ${memory.title}`}
      style={position}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        const buttons = Array.from(menuRef.current.querySelectorAll("button"));
        const current = buttons.indexOf(document.activeElement);
        const next = (current + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
        buttons[next].focus();
      }}
    >
      {[
        { label: "Edit", action: onEdit },
        { label: "Select Media", action: onSelectMedia },
        { label: "Delete", action: onDelete, className: "memory-menu-delete" },
      ].map(({ label, action, className }) => (
        <button
          key={label}
          type="button"
          role="menuitem"
          className={className}
          onClick={() => {
            onClose();
            action(memory);
          }}
        >
          {label}
        </button>
      ))}
    </div>
  );
};

export default MemoryContextMenu;
