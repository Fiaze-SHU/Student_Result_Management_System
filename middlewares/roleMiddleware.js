export const requireRole = (...roles) => {
  return (req, res, next) => {
    const role = req.session?.user?.role;
    if (!role || !roles.includes(role)) {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to access this resource.",
        data: null
      });
    }
    next();
  };
};
